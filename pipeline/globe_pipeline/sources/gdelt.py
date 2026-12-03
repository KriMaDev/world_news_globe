"""News from GDELT's Global Knowledge Graph (GKG 2.1), allowlisted outlets only.

GDELT publishes a file every 15 minutes listing the articles it has read, each with the page
title, URL, outlet, places mentioned (with coordinates, machine-coded from the full text) and
themes. We keep articles from the outlets in outlets.py that fall into one of our five
categories, and show the headline, outlet, time and link only.

GDELT data is free for any use with credit and a link to https://www.gdeltproject.org/.
Files are fetched politely: only those since the last run, a pause between downloads.
"""

from __future__ import annotations

import hashlib
import io
import logging
import re
import time
import zipfile
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta

from ..categorize import category_basis, hazard_of
from ..geocode import Gazetteer, place_name
from ..http import FetchError, get
from ..models import Event, Geo, Source
from ..normalize import clean_text
from ..outlets import clean_headline, is_sport_page, outlet_for_url
from ..severity import news_rating

LOG = logging.getLogger("globe_pipeline")

ID = "gdelt"
NAME = "GDELT Project (Global Knowledge Graph), allowlisted outlets"
HOMEPAGE = "https://www.gdeltproject.org/"
LAST_UPDATE = "https://data.gdeltproject.org/gdeltv2/lastupdate.txt"
FILE_URL = "https://data.gdeltproject.org/gdeltv2/{stamp}.gkg.csv.zip"
STEP = timedelta(minutes=15)
#: On a fresh start (no cursor), read this far back.
BACKFILL = timedelta(hours=6)
#: Never read more files than this in one run.
MAX_FILES = 24
PAUSE_SECONDS = 2.0
#: A file that could not be read is tried again on later runs for this long. After that it is
#: given up on, so a file GDELT never publishes can't make every run re-read the same hours.
RETRY_FOR = timedelta(hours=2)
#: Files that failed get one more try at the end of the same run, after this pause.
SECOND_TRY_PAUSE_SECONDS = 20.0
#: A file younger than this that can't be read is only counted, not reported to visitors: such
#: failures nearly always clear by the next run. Later runs keep retrying it (RETRY_FOR).
REPORT_AFTER = timedelta(hours=1)
MIN_TITLE_LENGTH = 20
#: A real GKG file unzips to a few tens of megabytes; anything far larger is not one.
MAX_UNZIPPED_BYTES = 500_000_000

_TITLE = re.compile(r"<PAGE_TITLE>(.*?)</PAGE_TITLE>", re.S)
# GKG 2.1 columns used (0-based).
COL_DATE, COL_URL, COL_THEMES, COL_LOCATIONS, COL_EXTRAS = 1, 4, 7, 10, 26
CITY_TYPES, REGION_TYPES, COUNTRY_TYPES = {3, 4}, {2, 5}, {1}


@dataclass(frozen=True)
class Mention:
    """One place an article mentions (a GKG V2Locations entry)."""

    type: int
    name: str
    fips: str
    lat: float
    lng: float
    offset: int


def stamp(moment: datetime) -> str:
    return moment.strftime("%Y%m%d%H%M%S")


def parse_stamp(text: str) -> datetime:
    return datetime.strptime(text, "%Y%m%d%H%M%S").replace(tzinfo=UTC)


def parse_mentions(field: str) -> list[Mention]:
    """The places in a V2Locations field, in the order the article mentions them."""
    mentions = []
    for entry in filter(None, field.split(";")):
        parts = entry.split("#")
        if len(parts) < 9 or not parts[5] or not parts[6]:
            continue
        try:
            mentions.append(
                Mention(
                    int(parts[0]),
                    parts[1],
                    parts[2],
                    float(parts[5]),
                    float(parts[6]),
                    int(parts[8] or 0),
                )
            )
        except ValueError:
            continue
    return sorted(mentions, key=lambda m: m.offset)


def _name_parts(mention: Mention) -> list[str]:
    """The parts of a place name ("Sanaa, Amanat Al Asimah, Yemen" -> three parts)."""
    return [part.strip() for part in mention.name.split(",") if len(part.strip()) > 2]


def _named_in(headline: str, mention: Mention) -> int:
    """How specifically the headline names this place: 2 for the place itself (its first
    name part), 1 for its country or region, 0 if not at all. Whole words or their start
    ("Russia" also matches "Russian"), case-insensitive."""
    parts = _name_parts(mention)
    for score, names in ((2, parts[:1]), (1, parts[1:])):
        for name in names:
            if re.search(r"\b" + re.escape(name), headline, re.I):
                return score
    return 0


_SPECIFICITY = {**dict.fromkeys(CITY_TYPES, 3), **dict.fromkeys(REGION_TYPES, 2), 1: 1}

#: Endings of nationality words ("Israeli", "Palestinians", "Chinese", "British", "Iranian").
_NATIONALITY_ENDINGS = ("i", "is", "ian", "ians", "ean", "eans", "ese", "ish", "an", "ans")

#: Whole-country mentions GDELT codes with another country's code: name -> ISO code. GDELT
#: tags "Palestinian" with Israel's code; GeoNames and the UN's M49 list have the Palestinian
#: Territory as its own entry (seen 18 Nov 2026, docs/architecture.md).
COUNTRY_FIXES = {"palestinian": "PS", "palestinians": "PS", "palestine": "PS"}


def _names_itself(headline: str, mention: Mention, gazetteer_names: frozenset[str]) -> bool:
    """Whether the headline names the place by its own name as a whole word ("West Bank"),
    not by a nationality word ("Israeli") or a word starting with the name ("Israeli" for
    "Israel")."""
    parts = _name_parts(mention)
    if not parts or not re.search(r"\b" + re.escape(parts[0]) + r"\b", headline, re.I):
        return False
    name = parts[0].lower()
    if mention.type in COUNTRY_TYPES and name not in gazetteer_names:
        return not name.endswith(_NATIONALITY_ENDINGS)
    return True


def _country_level(mentions: list[Mention], fips: str) -> Mention:
    """The article's country-level mention of a country (its centroid), else its first
    mention of anything in that country."""
    same = [m for m in mentions if m.fips == fips]
    return next((m for m in same if m.type in COUNTRY_TYPES), same[0])


def main_place(
    mentions: list[Mention], headline: str, gazetteer_names: frozenset[str] = frozenset()
) -> tuple[Mention, bool] | None:
    """The article's main place, and whether it is placed at country level only, or None.

    News is placed only where its headline names a place (GDELT also records adjectives,
    e.g. "German" for Germany, as mentions):
    1. A place the headline names itself (e.g. "Sanaa"): the most specific such place
       (city, then region, then country). On a tie, a place named by its own name wins over
       one named by a nationality word ("West Bank" over "Israeli"), then the earliest
       mentioned. `gazetteer_names`: country names in lower case, which are never taken
       for nationality words ("Iran", "Mali").
    2. Else a country or region the headline names as part of a place (e.g. "Russian
       diesel" names Russia): that country, at country level.
    3. Else None: the article is not placed on the globe. Guessing from the article's body
       too often picks the wrong country.
    """
    exact = [m for m in mentions if _named_in(headline, m) == 2]
    if exact:
        best = max(
            exact,
            key=lambda m: (
                _SPECIFICITY.get(m.type, 0),
                _names_itself(headline, m, gazetteer_names),
                -m.offset,
            ),
        )
        return best, False
    partial = [m for m in mentions if _named_in(headline, m) == 1]
    if partial:
        return _country_level(mentions, partial[0].fips), True
    return None


def geo_for(mention: Mention, gazetteer: Gazetteer, country_only: bool) -> Geo:
    """The place hierarchy for a GDELT place mention.

    For a town or region, the coordinates decide the country (via the gazetteer), not
    GDELT's own country code (GDELT tags Gaza with Israel's code). For a whole country,
    GDELT's country code decides: its point for a country is only a representative centroid,
    and Israel's lies so close to Gaza that the nearest town is in the Palestinian
    Territory (seen 8 Nov 2026)."""
    found = gazetteer.reverse(mention.lat, mention.lng)
    from_coordinates = found.country_code if found and found.country_code else None
    from_code = gazetteer.iso_from_fips(mention.fips)
    if mention.type in COUNTRY_TYPES:
        fixed = COUNTRY_FIXES.get(mention.name.strip().lower())
        iso2 = fixed if fixed in gazetteer.countries else from_code or from_coordinates
    else:
        iso2 = from_coordinates or from_code
    if country_only or mention.type in COUNTRY_TYPES:
        return gazetteer.geo_for_country(iso2, "country")
    first = _name_parts(mention)[0] if _name_parts(mention) else None
    if mention.type in CITY_TYPES:
        if found and found.precision == "city":
            return found
        return gazetteer.geo_for_country(iso2, "city", found.admin1 if found else None, first)
    return gazetteer.geo_for_country(iso2, "region", first)


def parse_rows(text: str, gazetteer: Gazetteer, now: datetime) -> tuple[list[Event], int]:
    """Events from one GKG file's text, and how many allowlisted items had no place."""
    events: dict[str, Event] = {}
    unplaced = 0
    names = frozenset(info["name"].lower() for info in gazetteer.countries.values())
    for line in text.splitlines():
        f = line.split("\t")
        if len(f) <= COL_EXTRAS:
            continue
        url = f[COL_URL]
        outlet = outlet_for_url(url)
        if outlet is None:
            continue
        title_match = _TITLE.search(f[COL_EXTRAS])
        title = clean_headline(clean_text(title_match.group(1)) if title_match else "", outlet)
        if len(title) < MIN_TITLE_LENGTH:
            continue
        themes = [t for t in f[COL_THEMES].split(";") if t]
        basis = category_basis(title, themes, url, sport_page=is_sport_page(url))
        categories = list(basis)
        if not categories:
            continue
        chosen = main_place(parse_mentions(f[COL_LOCATIONS]), title, names)
        if chosen is None:
            unplaced += 1
            continue
        mention, country_only = chosen
        geo = geo_for(mention, gazetteer, country_only)
        severity, reason, impact = news_rating(title)
        event_id = "gdelt:" + hashlib.sha1(url.encode()).hexdigest()[:16]
        published = parse_stamp(f[COL_DATE])
        events[event_id] = Event(
            id=event_id,
            title=title,
            place=place_name(geo, mention.name),
            lat=mention.lat,
            lng=mention.lng,
            severity=severity,
            severity_reason=reason,
            impact=impact,
            categories=categories,
            category_basis=basis,
            kind="news",
            feed=ID,
            hazard=hazard_of(title) if "natural-disasters" in categories else None,
            published=published,
            first_seen=now,
            sources=[Source(outlet.name, url, outlet.state_affiliated)],
            geo=geo,
            location_method="machine-coded",
        )
    return list(events.values()), unplaced


def latest_stamp() -> datetime:
    """The time stamp of GDELT's newest GKG file."""
    text = get(LAST_UPDATE).decode("utf-8")
    for line in text.splitlines():
        if line.endswith(".gkg.csv.zip"):
            return parse_stamp(line.rsplit("/", 1)[-1].split(".")[0])
    raise FetchError("GDELT lastupdate.txt lists no GKG file")


def stamps_to_fetch(cursor: datetime | None, latest: datetime) -> list[datetime]:
    """The 15-minute files after `cursor` up to `latest` (or a backfill), at most MAX_FILES."""
    start = cursor + STEP if cursor else latest - BACKFILL + STEP
    stamps = []
    moment = start
    while moment <= latest:
        stamps.append(moment)
        moment += STEP
    return stamps[-MAX_FILES:]


def next_cursor(failed: list[datetime], latest: datetime, now: datetime) -> datetime:
    """Where the next run should pick up: just before the oldest file still worth retrying,
    or at `latest` if there is none. Files read after a gap are read again next time; run.py
    drops the articles it already has, by web address."""
    retry = [moment for moment in failed if now - moment < RETRY_FOR]
    return min(retry) - STEP if retry else latest


def read_file(moment: datetime) -> str:
    """Downloads and unzips one GKG file.

    Raises:
        FetchError: when the download fails, or the file is damaged, empty or implausibly big.
    """
    url = FILE_URL.format(stamp=stamp(moment))
    data = get(url, timeout=90)
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            member = archive.infolist()[0]
            if member.file_size > MAX_UNZIPPED_BYTES:
                raise FetchError(f"{url}: unzips to {member.file_size} bytes")
            return archive.read(member).decode("utf-8", "replace")
    except (zipfile.BadZipFile, IndexError, EOFError, OSError) as error:
        raise FetchError(f"{url}: damaged file ({error})") from error


def _try_read(moment: datetime) -> str | None:
    """The file's text, or None if it could not be read (the reason goes to the run's log)."""
    try:
        return read_file(moment)
    except FetchError as error:
        LOG.warning("GDELT file %s failed: %s", stamp(moment), error)
        return None


def fetch(
    gazetteer: Gazetteer, now: datetime, cursor: datetime | None
) -> tuple[list[Event], datetime, dict[str, int]]:
    """New events since `cursor`, the new cursor, and counts for feeds.json."""
    latest = latest_stamp()
    events: list[Event] = []
    stats = {"files": 0, "missing_files": 0, "overdue_files": 0, "unplaced": 0}

    def take(text: str) -> None:
        found, unplaced = parse_rows(text, gazetteer, now)
        events.extend(found)
        stats["files"] += 1
        stats["unplaced"] += unplaced

    failed: list[datetime] = []
    for index, moment in enumerate(stamps_to_fetch(cursor, latest)):
        if index:
            time.sleep(PAUSE_SECONDS)
        text = _try_read(moment)
        if text is None:
            failed.append(moment)
        else:
            take(text)

    if failed:
        time.sleep(SECOND_TRY_PAUSE_SECONDS)
    still_failed: list[datetime] = []
    for moment in failed:
        text = _try_read(moment)
        if text is None:
            still_failed.append(moment)
        else:
            take(text)

    stats["missing_files"] = len(still_failed)
    stats["overdue_files"] = sum(1 for moment in still_failed if now - moment >= REPORT_AFTER)
    return events, next_cursor(still_failed, latest, now), stats
