"""Severity and category rules: every rule and its boundaries (docs/severity.md and
docs/categories.md describe them)."""

import re
from pathlib import Path

import pytest

from globe_pipeline.categorize import (
    CATEGORIES,
    HAZARD_WORDS,
    categorize_news,
    category_basis,
    hazard_of,
    section_categories,
)
from globe_pipeline.severity import (
    Severity,
    casualties_in,
    earthquake_severity,
    gdacs_severity,
    news_rating,
    news_severity,
)

ROOT = Path(__file__).resolve().parents[2]


@pytest.mark.parametrize(
    ("magnitude", "expected"),
    [
        (4.5, Severity.LOW),
        (4.99, Severity.LOW),
        (5.0, Severity.MODERATE),
        (5.99, Severity.MODERATE),
        (6.0, Severity.HIGH),
        (6.99, Severity.HIGH),
        (7.0, Severity.CRITICAL),
        (8.3, Severity.CRITICAL),
    ],
)
def test_earthquake_magnitude_bands(magnitude: float, expected: Severity) -> None:
    level, reason = earthquake_severity(magnitude, None)
    assert level == expected
    assert "USGS" in reason


@pytest.mark.parametrize(
    ("alert", "expected"),
    [
        ("green", Severity.LOW),
        ("yellow", Severity.MODERATE),
        ("orange", Severity.HIGH),
        ("red", Severity.CRITICAL),
    ],
)
def test_pager_alert_overrides_magnitude(alert: str, expected: Severity) -> None:
    level, reason = earthquake_severity(7.5, alert)
    assert level == expected
    assert "PAGER" in reason


@pytest.mark.parametrize(
    ("level", "expected"),
    [("Green", Severity.LOW), ("Orange", Severity.HIGH), ("Red", Severity.CRITICAL)],
)
def test_gdacs_levels(level: str, expected: Severity) -> None:
    assert gdacs_severity(level)[0] == expected


def test_gdacs_unknown_level_is_an_error() -> None:
    with pytest.raises(ValueError):
        gdacs_severity("Purple")


@pytest.mark.parametrize(
    ("headline", "deaths"),
    [
        ("At least 12 killed in market blast", 12),
        ("Airstrike kills 22 people near capital", 22),
        ("Death toll rises to 1,250 after quake", 1250),
        ("Dozens killed as crisis mounts", 24),
        ("Hundreds feared dead after ferry sinks", 200),
        ("Three dead after storm", 3),
        ("Floods leave 40 dead", 40),
        ("Parliament passes budget", None),
        ("Police kill time before protest", None),
    ],
)
def test_casualties_in_headlines(headline: str, deaths: int | None) -> None:
    assert casualties_in(headline) == deaths


@pytest.mark.parametrize(
    ("headline", "expected"),
    [
        ("Three dead after storm", Severity.MODERATE),
        ("Nine killed in attack", Severity.MODERATE),
        ("At least 10 killed in attack", Severity.HIGH),
        ("99 dead after floods", Severity.HIGH),
        ("Death toll rises to 100", Severity.CRITICAL),
        ("State of emergency declared as river rises", Severity.MODERATE),
        ("Thousands evacuated ahead of cyclone", Severity.MODERATE),
        ("Central bank holds interest rates", Severity.LOW),
    ],
)
def test_news_severity(headline: str, expected: Severity) -> None:
    level, reason = news_severity(headline)
    assert level == expected
    assert reason


def test_reasons_quote_the_headline() -> None:
    assert news_severity("Airstrike kills 22 people")[1] == "Headline reports 22 deaths"
    assert news_severity("Three dead after storm")[1] == "Headline reports three deaths"
    assert news_severity("Dozens killed as crisis mounts")[1] == (
        'Headline reports "Dozens" of deaths (counted as 24)'
    )


def test_headline_words_decide_categories() -> None:
    assert categorize_news(
        "Troops advance as ceasefire collapses", ["ECON_INFLATION", "ECON_TAXATION"]
    ) == ["war"]
    assert categorize_news("Election results delayed as floods hit polling stations", []) == [
        "politics",
        "natural-disasters",
    ]


def test_themes_give_one_category_when_the_headline_has_no_listed_word() -> None:
    themes = ["ARMEDCONFLICT", "MILITARY", "ECON_STOCKMARKET"]
    assert categorize_news("What next for the region?", themes) == ["war"]


def test_one_theme_alone_is_not_enough() -> None:
    assert categorize_news("What next for the region?", ["ECON_STOCKMARKET"]) == []


def test_health_and_outbreaks() -> None:
    assert categorize_news("Cholera outbreak spreads in coastal provinces", []) == ["health"]
    assert categorize_news("Bird flu found on second farm", []) == ["health"]
    assert categorize_news(
        "What experts say about the new variant", ["HEALTH_PANDEMIC", "TAX_DISEASE_CORONAVIRUS"]
    ) == ["health"]
    # "Who is ..." is not the World Health Organization.
    assert "health" not in categorize_news("Who is the new prime minister?", [])
    assert news_severity("WHO declares a pandemic")[0] == Severity.MODERATE


@pytest.mark.parametrize(
    ("headline", "expected"),
    [
        ("Sample: COP31 talks run late over emissions targets", ["climate"]),
        ("Sample: glaciers shrink faster than forecast", ["climate"]),
        ("Sample: gunman arrested after shooting at market", ["crime"]),
        ("Sample: former mayor sentenced for fraud", ["politics", "crime"]),
        ("Sample: refugees cross the border as famine spreads", ["humanitarian"]),
        ("Sample: aid convoy reaches the city", ["humanitarian"]),
        ("Sample: astronauts return from the space station", ["science"]),
        ("Sample: telescope spots a distant galaxy", ["science"]),
        ("Sample: Olympics host city named", ["sport"]),
        ("Sample: parliament votes on World Cup stadium funding", ["politics", "sport"]),
    ],
)
def test_new_categories_from_headline_words(headline: str, expected: list[str]) -> None:
    assert categorize_news(headline, []) == expected


def test_science_moved_out_of_technology() -> None:
    assert categorize_news("Sample: rocket carries a new satellite", []) == ["science"]
    assert categorize_news("Sample: new AI chips unveiled", []) == ["technology"]


def test_new_categories_avoid_ambiguous_words() -> None:
    # A clinical trial is not a court case, military aid is not humanitarian aid.
    assert "crime" not in categorize_news("Sample: vaccine trial shows strong results", [])
    assert "humanitarian" not in categorize_news("Sample: military aid package approved", [])


def test_new_categories_from_themes() -> None:
    assert categorize_news(
        "Sample: what next?", ["ENV_CLIMATECHANGE", "WB_567_CLIMATE_CHANGE"]
    ) == ["climate"]
    assert categorize_news("Sample: what next?", ["SOC_GENERALCRIME", "ARREST", "KILL"]) == [
        "crime"
    ]
    assert categorize_news("Sample: what next?", ["REFUGEES", "DISPLACED"]) == ["humanitarian"]
    # Oil and mining are ENV_ themes too, but not climate.
    assert categorize_news("Sample: what next?", ["ENV_OIL", "ENV_MINING"]) == []


def test_sport_section_is_sport_only() -> None:
    # Sport headlines use words that mean something else elsewhere.
    headline = "Sample: striker's offensive display storms past the defence"
    assert categorize_news(headline, ["MILITARY", "ARMEDCONFLICT"], sport_page=True) == ["sport"]
    assert "war" in categorize_news(headline, [])


def test_outlet_section_in_the_address_leads() -> None:
    url = "https://www.theguardian.com/business/2026/nov/08/sample-story"
    assert section_categories(url) == {"economic": "business"}
    # The section and the headline words both count, each with its basis.
    basis = category_basis("Sample: minister defends the plan", [], url)
    assert basis == {"politics": "headline", "economic": "section:business"}
    # Topics are not used when the section gives a category.
    assert category_basis("Sample: what next?", ["ARMEDCONFLICT", "MILITARY"], url) == {
        "economic": "section:business"
    }


def test_only_folders_count_not_the_article_name() -> None:
    assert section_categories("https://www.dw.com/en/health/a-123") == {"health": "health"}
    assert section_categories("https://example.com/news/business") == {}
    # Place folders say nothing.
    assert section_categories("https://www.cbc.ca/news/canada/toronto/story-1") == {}


def test_basis_of_headline_topics_and_sport() -> None:
    assert category_basis("Sample: refugees reach the coast", []) == {"humanitarian": "headline"}
    assert category_basis("Sample: what next?", ["REFUGEES", "DISPLACED"]) == {
        "humanitarian": "topics"
    }
    assert category_basis("Sample: a big win", [], sport_page=True) == {"sport": "sport-section"}


def test_categories_match_the_site() -> None:
    types = (ROOT / "frontend" / "src" / "types.ts").read_text(encoding="utf-8")
    block = types.split("export const CATEGORIES", 1)[1].split("] as const", 1)[0]
    assert tuple(re.findall(r"['\"]([a-z-]+)['\"]", block)) == CATEGORIES


def test_whole_words_only() -> None:
    # "warm" is not "war", "chain" is not "ai".
    assert categorize_news("Warm weather and supply chain worries", []) == []


@pytest.mark.parametrize(
    ("headline", "code"),
    [
        ("Strong earthquake shakes coastal towns", "EQ"),
        ("Tsunami warning after undersea earthquake", "TS"),
        ("Typhoon brings flooding to northern islands", "TC"),
        ("Volcano erupts, flights cancelled", "VO"),
        ("Wildfires force thousands to flee", "WF"),
        ("Flash floods sweep through valley villages", "FL"),
        ("Landslide buries mountain road", "LS"),
        ("Avalanche kills two skiers", "AV"),
        ("Drought leaves reservoirs at record lows", "DR"),
        ("Heat wave grips the capital", "HW"),
        ("Tornado tears through farmland", "ST"),
        ("Parliament debates the budget", None),
        ("Stormont assembly meets again", None),
    ],
)
def test_hazard_type_from_headline(headline: str, code: str | None) -> None:
    assert hazard_of(headline) == code


def test_every_hazard_code_has_a_label_on_the_site() -> None:
    types = (ROOT / "frontend" / "src" / "types.ts").read_text(encoding="utf-8")
    block = types.split("export const HAZARD_LABELS", 1)[1].split("};", 1)[0]
    labelled = set(re.findall(r"^\s+([A-Z]{2}):", block, re.M))
    gdacs = {"EQ", "TC", "FL", "VO", "DR", "WF"}
    assert {code for code, _ in HAZARD_WORDS} | gdacs == labelled


# Category review 2026 (18 Nov 2026): made-up headlines for each change.
@pytest.mark.parametrize(
    ("headline", "category"),
    [
        ("Sample: test air attacks hit a made-up city overnight", "war"),
        ("Sample: governor and mayor clash over test plan", "politics"),
        ("Sample: what the midterms mean for a test state", "politics"),
        ("Sample: teachers go on strike over test pay", "economic"),
        ("Sample: test cloud outage disrupts email services", "cyber"),
        ("Sample: hackers claim test data breach", "cyber"),
        ("Sample: first test vaccine plant opens", "health"),
        ("Sample: hantavirus cluster linked to a test ship", "health"),
        ("Sample: test country pledges methane cuts", "climate"),
    ],
)
def test_category_review_2026_words(headline: str, category: str) -> None:
    assert category in categorize_news(headline, [])


def test_category_review_2026_ambiguous_words_stay_out() -> None:
    assert "technology" not in categorize_news("Sample: first test vaccine plant opens", [])
    assert "war" not in categorize_news("Sample: teachers go on strike over test pay", [])


# Cyber & outages (18 Nov 2026): its own category, the words no longer in Technology.
@pytest.mark.parametrize(
    "headline",
    [
        "Sample: ransomware attack shuts test hospital systems",
        "Sample: nationwide power cut leaves test country in the dark",
        "Sample: internet shutdown ordered during test exams",
        "Sample: test company confirms cyber-attack",
    ],
)
def test_cyber_and_outages_words(headline: str) -> None:
    categories = categorize_news(headline, [])
    assert "cyber" in categories
    assert "technology" not in categories


def test_cyber_section() -> None:
    assert category_basis(
        "Sample: test firm patches its systems", [], "https://example.org/cybersecurity/a-1"
    ) == {"cyber": "section:cybersecurity"}


# ---------- News counts (owner's report, 3 Dec 2026: 10 deaths ranked above thousands) ----------


@pytest.mark.parametrize(
    "headline",
    [
        "Man, 24, dead after incident involving police",
        "Man, 64, and woman, 69, dead after crash",
        "Boy, 11, killed after being hit by car",
        "Man, 87, who died after being hit by car named by police",
    ],
)
def test_ages_are_not_death_counts(headline: str) -> None:
    assert casualties_in(headline) is None
    assert news_severity(headline)[0] == Severity.LOW


@pytest.mark.parametrize(
    ("headline", "deaths"),
    [
        ("Ebola deaths in DR Congo top 6,000: health authorities", 6000),
        ("Niger governor campaigns as gunmen kill dozens", 24),
        ("Fires, explosions kill 21 in the capital this year", 21),
        ("Death toll passes 1,000 after quake", 1000),
        ("Nepal death toll jumps to 5,366 in August flood", 5366),
        ("Flood deaths rise to 300", 300),
    ],
)
def test_more_ways_to_report_deaths(headline: str, deaths: int) -> None:
    assert casualties_in(headline) == deaths


@pytest.mark.parametrize(
    ("headline", "expected"),
    [
        ("Nearly 800 displaced in one day", Severity.LOW),
        ("Thousands of families flee into the neighbouring country", Severity.MODERATE),
        ("Storm leaves 5 dead, nearly 20,000 displaced", Severity.HIGH),
        ("Around 700,000 displaced by conflict in the south", Severity.CRITICAL),
        ("9 injured in bus crash", Severity.LOW),
        ("Dozens injured in protest", Severity.MODERATE),
        ("Blast leaves 150 wounded", Severity.HIGH),
        ("Thousands injured as quake strikes", Severity.HIGH),
        ("Russian strike kills two, wounds 60", Severity.MODERATE),
        ("Court traces 2,510 missing persons", Severity.LOW),
    ],
)
def test_displaced_and_injured_count_too(headline: str, expected: Severity) -> None:
    assert news_severity(headline)[0] == expected


def test_reasons_name_what_was_counted() -> None:
    assert news_severity("Around 700,000 displaced by conflict")[1] == (
        "Headline reports 700,000 displaced"
    )
    assert news_severity("Dozens injured in protest")[1] == (
        'Headline reports "Dozens" injured (counted as 24)'
    )


def test_impact_ranks_within_a_level() -> None:
    assert news_rating("Death toll rises to 1,000")[2] == 1000
    assert news_rating("999 dead after floods")[2] == 999
    # 1,000 displaced or 10 injured weigh as one death.
    assert news_rating("Around 700,000 displaced")[2] == 700
    assert news_rating("11 killed, 181 hospitalized after poisoning")[2] == pytest.approx(18.1)
    assert news_rating("Central bank holds interest rates")[2] is None
