"""Severity: the four-level scale and the documented rules that assign it.

Every rule here is written out in docs/severity.md; change both together, with tests. Each
rule returns the level and a short reason in plain words, shown on the event's card.
"""

from __future__ import annotations

import re
from enum import IntEnum


class Severity(IntEnum):
    """Four ordered severity levels. Higher value means more severe."""

    LOW = 1
    MODERATE = 2
    HIGH = 3
    CRITICAL = 4

    @property
    def label(self) -> str:
        """Lower-case name used in the published JSON, e.g. ``"moderate"``."""
        return self.name.lower()

    @classmethod
    def from_label(cls, label: str) -> Severity:
        """Parse a level from its JSON label, ignoring case and surrounding spaces.

        Raises:
            ValueError: if the label is not one of the four levels.
        """
        try:
            return cls[label.strip().upper()]
        except KeyError:
            valid = ", ".join(level.label for level in cls)
            raise ValueError(f"Unknown severity {label!r}; expected one of: {valid}") from None


# Okabe-Ito colours, colourblind-safe. Keep in sync with docs/severity.md,
# frontend/src/severity.ts and frontend/src/style.css (tests check all of them).
SEVERITY_COLORS: dict[Severity, str] = {
    Severity.LOW: "#56B4E9",
    Severity.MODERATE: "#F0E442",
    Severity.HIGH: "#E69F00",
    Severity.CRITICAL: "#D55E00",
}

Rated = tuple[Severity, str]

# ---------- Earthquakes (USGS) ----------

PAGER_LEVELS = {
    "green": Severity.LOW,
    "yellow": Severity.MODERATE,
    "orange": Severity.HIGH,
    "red": Severity.CRITICAL,
}


def earthquake_severity(magnitude: float, pager_alert: str | None) -> Rated:
    """USGS PAGER alert if given, else magnitude: under 5 low, 5-5.9 moderate, 6-6.9 high,
    7 and above critical."""
    if pager_alert and pager_alert.lower() in PAGER_LEVELS:
        level = PAGER_LEVELS[pager_alert.lower()]
        return level, f"USGS PAGER {pager_alert.lower()} alert (magnitude {magnitude:.1f})"
    if magnitude >= 7:
        level = Severity.CRITICAL
    elif magnitude >= 6:
        level = Severity.HIGH
    elif magnitude >= 5:
        level = Severity.MODERATE
    else:
        level = Severity.LOW
    return level, f"Magnitude {magnitude:.1f} (USGS)"


# ---------- GDACS alerts ----------

GDACS_LEVELS = {"green": Severity.LOW, "orange": Severity.HIGH, "red": Severity.CRITICAL}


def gdacs_severity(alert_level: str) -> Rated:
    """GDACS alert level: Green low, Orange high, Red critical."""
    level = GDACS_LEVELS.get(alert_level.strip().lower())
    if level is None:
        raise ValueError(f"Unknown GDACS alert level {alert_level!r}")
    return level, f"GDACS {alert_level.strip().capitalize()} alert (severity derived from it)"


# ---------- News reports ----------

#: Words for numbers that headlines use instead of digits.
NUMBER_WORDS = {
    "one": 1,
    "two": 2,
    "three": 3,
    "four": 4,
    "five": 5,
    "six": 6,
    "seven": 7,
    "eight": 8,
    "nine": 9,
    "ten": 10,
    "eleven": 11,
    "twelve": 12,
    "a dozen": 12,
    "dozens": 24,
    "scores": 40,
    "hundreds": 200,
    "thousands": 2000,
}
#: Words that give no exact count; the reason quotes them with the value they count as.
VAGUE_NUMBERS = frozenset({"a dozen", "dozens", "scores", "hundreds", "thousands"})
# A number is "1,250" (groups of three after commas) or plain digits, never "24," with the
# comma that follows an age ("Man, 24, dead"): the comma must not be read as part of a count.
_NUMBER = (
    r"(\d{1,3}(?:,\d{3})+(?!\d)|\d+|" + "|".join(sorted(NUMBER_WORDS, key=len, reverse=True)) + r")"
)
_ABOUT = r"(?:at least\s+|more than\s+|over\s+|nearly\s+|almost\s+|some\s+|about\s+|around\s+)?"
#: Up to two words between a count and what it counts ("12 people dead", "dozens of civilians").
_BETWEEN = r"\s+(?:of\s+)?(?:\w+\s+){0,2}?"


def _patterns(*sources: str) -> tuple[re.Pattern[str], ...]:
    return tuple(re.compile(source, re.I) for source in sources)


#: What a headline can count, the patterns that find it, and the levels its count gives.
_DEATHS = _patterns(
    # "at least 12 killed", "12 people dead", "dozens of civilians killed", "30 die"
    _NUMBER + _BETWEEN + r"(?:killed|dead|die[sd]?|deaths|feared dead|lives lost)\b",
    # "kills 12", "gunmen kill dozens", "killing at least 30 people"
    r"\bkill(?:s|ing|ed)?\s+" + _ABOUT + _NUMBER,
    # "death toll rises to 40", "toll climbs to 120", "toll passes 1,000"
    r"\btoll\s+(?:\w+\s+){0,2}?(?:to|at|of|reaches|hits|tops|passes|exceeds|nears|surpasses)\s+"
    + _ABOUT
    + _NUMBER,
    # "Ebola deaths in DR Congo top 6,000", "deaths rise to 300"
    r"\bdeaths?\s+(?:\w+\s+){0,4}?(?:tops?|pass(?:es)?|exceeds?|surpass(?:es)?|reach(?:es)?|"
    r"hits?|nears?|(?:rises?|climbs?|jumps?|soars?|grows?) to)\s+" + _ABOUT + _NUMBER,
)
_DISPLACED = _patterns(
    # "700,000 displaced", "thousands of Congolese flee", "20,000 left homeless"
    _NUMBER + _BETWEEN + r"(?:displaced|homeless|flee|fled|fleeing|evacuated|uprooted)\b",
    # "displacing nearly 200 people", "forces out 5,000"
    r"\b(?:displac(?:es|ed|ing)|uproot(?:s|ed|ing)|evacuat(?:es|ed|ing)|forc(?:es|ed|ing) out)\s+"
    + _ABOUT
    + _NUMBER,
)
_INJURED = _patterns(
    # "dozens injured", "181 hospitalized"
    _NUMBER + _BETWEEN + r"(?:injured|wounded|hurt|hospitali[sz]ed)\b",
    # "wounds 60", "injures dozens"
    r"\b(?:injur(?:es|ing)|wound(?:s|ing))\s+" + _ABOUT + _NUMBER,
)

#: For each thing counted: its patterns, the levels its count reaches (highest first), its
#: words in the reason, and how many of it weigh as much as one death when events of the same
#: level are ranked (the ratio of its thresholds to those of deaths).
_Measure = tuple[str, tuple[re.Pattern[str], ...], tuple[tuple[int, Severity], ...], int]
_MEASURES: tuple[_Measure, ...] = (
    (
        "deaths",
        _DEATHS,
        ((100, Severity.CRITICAL), (10, Severity.HIGH), (1, Severity.MODERATE)),
        1,
    ),
    (
        "displaced",
        _DISPLACED,
        ((100_000, Severity.CRITICAL), (10_000, Severity.HIGH), (1_000, Severity.MODERATE)),
        1_000,
    ),
    ("injured", _INJURED, ((100, Severity.HIGH), (10, Severity.MODERATE)), 10),
)

#: Terms that signal a serious, ongoing situation without a count: moderate.
HAZARD_TERMS = (
    "state of emergency",
    "evacuat",
    "martial law",
    "curfew",
    "air strike",
    "airstrike",
    "missile strike",
    "drone strike",
    "shelling",
    "invasion",
    "coup",
    "explosion",
    "outbreak",
    "epidemic",
    "pandemic",
    "famine",
    "tsunami warning",
    "hostage",
    "massacre",
)


def _to_number(text: str) -> int:
    word = text.lower()
    if word in NUMBER_WORDS:
        return NUMBER_WORDS[word]
    return int(word.replace(",", ""))


def _counts(headline: str, patterns: tuple[re.Pattern[str], ...]) -> list[tuple[int, str]]:
    """Every count the patterns find, as (number, the headline's own words for it)."""
    return [
        (_to_number(match.group(1)), match.group(1))
        for pattern in patterns
        for match in pattern.finditer(headline)
    ]


def casualties_in(headline: str) -> int | None:
    """The largest number of deaths a headline reports, or None."""
    found = _counts(headline, _DEATHS)
    return max(number for number, _ in found) if found else None


def _reason(measure: str, number: int, words: str) -> str:
    if words.lower() in VAGUE_NUMBERS:
        counted = "of deaths" if measure == "deaths" else measure
        return f'Headline reports "{words}" {counted} (counted as {number:,})'
    if measure == "deaths":
        return f"Headline reports {words.lower()} deaths"
    return f"Headline reports {words.lower()} {measure}"


def news_rating(headline: str) -> tuple[Severity, str, float | None]:
    """Level, reason and impact of a news headline.

    Counts in the headline decide the level: deaths 1+ moderate, 10+ high, 100+ critical;
    people displaced or fleeing 1,000+ moderate, 10,000+ high, 100,000+ critical; injured 10+
    moderate, 100+ high. The highest wins (deaths first on a tie). Without a count, a listed
    hazard term gives moderate, and anything else is low.

    The impact ranks events of the same level ("most severe first"): the count in deaths, or
    what weighs as much (1,000 displaced or 10 injured count as one death). None without a count.
    """
    best: tuple[Severity, str] | None = None
    impact: float | None = None
    for measure, patterns, levels, per_death in _MEASURES:
        found = _counts(headline, patterns)
        if not found:
            continue
        number, words = max(found)
        weight = number / per_death
        impact = weight if impact is None else max(impact, weight)
        level = next((lvl for least, lvl in levels if number >= least), None)
        if level is not None and (best is None or level > best[0]):
            best = (level, _reason(measure, number, words))
    if best is not None:
        return best[0], best[1], impact
    lowered = headline.lower()
    for term in HAZARD_TERMS:
        if term in lowered:
            return Severity.MODERATE, f'Headline mentions "{term.rstrip()}"', impact
    return Severity.LOW, "No counted deaths, displaced, injured or listed hazard terms", impact


def news_severity(headline: str) -> Rated:
    """The level and reason of a news headline (see news_rating)."""
    level, reason, _ = news_rating(headline)
    return level, reason


# ---------- WHO Disease Outbreak News ----------

#: Diseases that make a WHO report critical, matched as a word start in WHO's own title
#: (the owner's rule, 18 Nov 2026: the most dangerous outbreaks are one level).
WHO_CRITICAL = (
    "ebola",
    "marburg",
    "smallpox",
    "plague",
    "nipah",
    "middle east respiratory syndrome",
    "mers",
    "avian influenza",
    "novel influenza",
    "influenza a(h",
    "cholera",
    "yellow fever",
    "mpox",
    "poliomyelitis",
    "polio",
    "diphtheria",
    "lassa",
    "crimean-congo",
    "undetermined",
)
#: Deaths in WHO's summary that make any other report high (as for news headlines).
WHO_HIGH_DEATHS = 10


def who_severity(title: str, summary: str = "") -> Rated:
    """A WHO outbreak report: a disease in WHO_CRITICAL in the title is critical. Any other
    report is high when WHO's summary counts 10 or more deaths, else moderate (WHO only
    publishes notable outbreaks, so never low). The summary is read for the number only."""
    lowered = title.lower()
    for disease in WHO_CRITICAL:
        if re.search(r"(?<![a-z])" + re.escape(disease), lowered):
            return Severity.CRITICAL, f'WHO outbreak report on "{disease}" (critical by our list)'
    deaths = casualties_in(summary)
    if deaths is not None and deaths >= WHO_HIGH_DEATHS:
        return Severity.HIGH, f"WHO report counts {deaths:,} deaths"
    if deaths:
        return Severity.MODERATE, f"WHO report counts {deaths:,} deaths (under 10)"
    return Severity.MODERATE, "WHO outbreak report (every report is at least moderate)"


# ---------- Cloudflare Radar internet outages ----------

RADAR_TYPES = {
    "NATIONWIDE": Severity.HIGH,
    "REGIONAL": Severity.MODERATE,
    "NETWORK": Severity.LOW,
    "PLATFORM": Severity.LOW,
}


def radar_severity(outage_type: str, outage_cause: str) -> Rated:
    """A Radar outage by its reach: nationwide high, and critical when Radar marks it as
    government-directed (an internet shutdown); regional moderate; one network or platform
    low. An unknown type counts as one network."""
    kind = outage_type.strip().upper()
    cause = outage_cause.strip().upper()
    if kind == "NATIONWIDE" and cause == "GOVERNMENT_DIRECTED":
        return Severity.CRITICAL, "Nationwide internet shutdown ordered by a government (Radar)"
    level = RADAR_TYPES.get(kind, Severity.LOW)
    reach = {"NATIONWIDE": "Nationwide", "REGIONAL": "Regional"}.get(kind, "One network's")
    return level, f"{reach} internet outage (Cloudflare Radar)"
