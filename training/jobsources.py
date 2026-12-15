"""Job postings for the training dataset.

The teacher model writes a tailoring plan for each posting, and the 14B and
4B students learn from those plans. A posting only teaches which projects fit
which kind of job, so old and expired postings are as good as new ones.

Sources:
  * your saved opportunities (data/job_descriptions.jsonl in the kit);
  * public job-posting datasets on Hugging Face (downloaded in Colab), which
    their authors share for research and education;
  * optional: your own extra postings in data/extra_jobs.jsonl, one JSON
    object per line with at least a title and a description (old ones are fine).

Postings are normalised to the dashboard's opportunity format (the fields
cvtailor.job_text reads), tagged by field, level, language and length, and
sampled so every field, both languages and short and long postings appear,
plus about 10% poor matches.
"""
import hashlib
import html
import json
import random
import re

# Public datasets tried in Colab. A dataset that fails to load is skipped.
HF_DATASETS = [
    "Sundaydream/tech-jobs-dataset-2026",       # ~1k tech postings, English (research/education use)
    "nathansutton/data-science-job-descriptions",  # data science postings, English
    "jacob-hugging-face/job-descriptions",      # mixed postings, English
    "adlbh/rekrute-2005-2022",                  # ~100k postings from ReKrute (Morocco), mostly French, 2005-2022
]

FIELDS = {
    "vision": r"computer vision|vision par ordinateur|vision artificielle|image processing|traitement d.images|opencv|object detection|segmentation|yolo|imagerie|imaging|lidar|point cloud|video analytics",
    "nlp": r"\bnlp\b|natural language|traitement (automatique )?du langage|\bllms?\b|large language model|language model|chatbot|\brag\b|speech recognition|text mining|transformers?\b",
    "data": r"data scien|data analy|data engineer|machine learning|apprentissage automatique|\bml\b|statisti|big data|\bspark\b|\bsql\b|business intelligence|power bi|analytics|données|data mining|deep learning",
    "backend": r"back.?end|full.?stack|\bapi\b|django|flask|fastapi|node\.?js|spring|microservice|kubernetes|docker|devops|cloud|\baws\b|azure|développeur web|web developer|software engineer|ingénieur logiciel",
    "embedded": r"embedded|embarqu|firmware|fpga|microcontr|\brtos\b|\biot\b|systèmes? temps réel|real.?time systems|robotique|robotics|\bros\b|electronics|électronique",
    "security": r"security|sécurité|cyber|pentest|penetration test|\bsoc\b|threat|cryptograph|forensic|vulnerab",
    "research": r"research|recherche|\bphd\b|doctora|laborator|\blab\b|thesis|thèse|postdoc|scientist|chercheur",
}
FIELD_RE = {k: re.compile(v, re.I) for k, v in FIELDS.items()}
LEVEL_RE = re.compile(r"intern|stage|stagiaire|apprenti|alternan|junior|graduate|new grad|entry.?level|débutant|\bpfe\b|fin d.études|trainee|working student", re.I)
FRENCH_RE = re.compile(r"\b(nous|vous|avec|pour|les|des|une|dans|sont|être|poste|profil|missions?|compétences)\b", re.I)
ENGLISH_RE = re.compile(r"\b(we|you|with|for|the|and|our|will|are|role|skills|experience|team)\b", re.I)

TITLE_KEYS = ("title", "job_title", "position", "poste_title", "jobtitle", "name", "role")
ORG_KEYS = ("company", "company_name", "organization", "entreprise", "employer")
CITY_KEYS = ("city", "location", "ville", "région", "region")
DESC_KEYS = ("description", "job_description", "jobdescription", "description_text", "content", "text", "body", "poste",
             "profil recherché", "missions", "qualités requises pour réussir dans ce rôle")


def clean_text(value):
    text = html.unescape(re.sub(r"<[^>]+>", " ", str(value)))
    return re.sub(r"\s+", " ", text).strip()


def _get(row, keys):
    low = {str(k).lower(): v for k, v in row.items()}
    for k in keys:
        v = low.get(k)
        if isinstance(v, str) and v.strip():
            return clean_text(v)
    return ""


def normalize(row, source):
    """One raw posting (any column names) -> the opportunity format, or None."""
    title = _get(row, TITLE_KEYS)
    parts = []
    low = {str(k).lower(): v for k, v in row.items()}
    for k in DESC_KEYS:
        v = low.get(k)
        if isinstance(v, str) and len(v.strip()) > 40:
            parts.append(clean_text(v))
    if not parts:  # unknown schema: every long text column except the title
        parts = [clean_text(v) for k, v in row.items() if isinstance(v, str) and len(v) > 80 and clean_text(v) != title]
    description = "\n".join(dict.fromkeys(parts))
    if not title or len(description) < 200:
        return None
    key = hashlib.sha1((source + "|" + title.lower() + "|" + description[:300].lower()).encode()).hexdigest()[:16]
    return {
        "id": f"{source.split('/')[-1][:20]}-{key}",
        "source": source,
        "organization": _get(row, ORG_KEYS)[:120],
        "position": title[:200],
        "research_area": "",
        "city": _get(row, CITY_KEYS)[:80],
        "country": "",
        "opportunity_type": "internship" if LEVEL_RE.search(title) else "job",
        "requirements": [],
        "description": description[:8000],
    }


def tags(job):
    text = f"{job.get('position', '')} {job.get('research_area', '')} {job.get('description', '')[:4000]}"
    title = job.get("position", "")
    head = text[:1500]
    scores = {k: len(r.findall(head)) * 3 + len(r.findall(text)) for k, r in FIELD_RE.items()}
    best = max(scores, key=scores.get)
    field = best if scores[best] >= 3 else "other"
    fr, en = len(FRENCH_RE.findall(text[:3000])), len(ENGLISH_RE.findall(text[:3000]))
    n = len(job.get("description", ""))
    return {
        "field": field,
        "level": "junior" if LEVEL_RE.search(f"{title} {job.get('opportunity_type', '')}") else "any",
        "lang": "fr" if fr > en else "en",
        "length": "short" if n < 1200 else "long" if n > 3500 else "medium",
    }


def dedupe(jobs):
    seen, out = set(), []
    for j in jobs:
        k = re.sub(r"\W+", " ", (j.get("position", "") + " " + j.get("description", "")[:400]).lower()).strip()
        if k not in seen:
            seen.add(k)
            out.append(j)
    return out


# Share of the public sample per field; "other" holds the poor matches
# (marketing, finance, sales...) so the model learns to pick your best
# projects without inventing anything when little fits.
MIX = {"vision": 0.13, "nlp": 0.13, "data": 0.15, "backend": 0.13, "embedded": 0.12, "security": 0.10,
       "research": 0.14, "other": 0.10}


def sample(jobs, n, seed=7, min_french=0.25):
    """A varied sample: fields by MIX, junior postings first, French and
    English, short, medium and long postings mixed."""
    rng = random.Random(seed)
    pool = {}
    for j in jobs:
        t = j.setdefault("tags", tags(j))
        pool.setdefault(t["field"], []).append(j)
    picked = []
    for field, share in MIX.items():
        group = pool.get(field, [])
        want = round(n * share)
        # Round-robin across (length, level) so no one kind dominates; French
        # keeps its natural share, topped up to min_french below.
        buckets = {}
        for j in group:
            t = j["tags"]
            buckets.setdefault((t["length"], t["level"]), []).append(j)
        for b in buckets.values():
            rng.shuffle(b)
        order = sorted(buckets, key=lambda k: (k[1] != "junior", rng.random()))
        got = []
        while len(got) < want and any(buckets[k] for k in order):
            for k in order:
                if buckets[k] and len(got) < want:
                    got.append(buckets[k].pop())
        picked += got
    # Fill up from whatever is left (fields with too few postings).
    ids = {id(j) for j in picked}
    left = [j for j in jobs if id(j) not in ids]
    rng.shuffle(left)
    picked += left[: max(0, n - len(picked))]
    # Make sure French postings are well represented when there are enough:
    # swap English postings for French ones of the same field.
    ids = {id(j) for j in picked}
    spare_fr = [j for j in jobs if j["tags"]["lang"] == "fr" and id(j) not in ids]
    rng.shuffle(spare_fr)
    fr = sum(1 for j in picked if j["tags"]["lang"] == "fr")
    for j in spare_fr:
        if fr >= min_french * len(picked):
            break
        same = [i for i, p in enumerate(picked) if p["tags"]["lang"] == "en" and p["tags"]["field"] == j["tags"]["field"]]
        if same:
            picked[rng.choice(same)] = j
            fr += 1
    rng.shuffle(picked)
    return picked[:n]


def summary(jobs):
    out = {}
    for key in ("field", "lang", "length", "level"):
        counts = {}
        for j in jobs:
            v = j.get("tags", tags(j))[key]
            counts[v] = counts.get(v, 0) + 1
        out[key] = dict(sorted(counts.items(), key=lambda x: -x[1]))
    return out


def load_hf(name, max_rows=6000, seed=7):
    """Rows of a public Hugging Face dataset as opportunities (Colab only)."""
    from datasets import load_dataset
    ds = load_dataset(name, split="train")
    idx = list(range(len(ds)))
    random.Random(seed).shuffle(idx)
    out = []
    for i in idx[:max_rows]:
        job = normalize(ds[i], name)
        if job:
            out.append(job)
    return out


def load_jsonl(path, source):
    out = []
    with open(path, encoding="utf-8") as fh:
        for line in fh:
            if line.strip():
                row = json.loads(line)
                job = normalize(row, source) if "position" not in row else dict(row, source=source)
                if job:
                    job.setdefault("id", source + "-" + hashlib.sha1(line.encode()).hexdigest()[:12])
                    out.append(job)
    return out


def holdout_ids(jobs, share=0.1, seed=7):
    """About 10% of the postings of each source, kept out of training for the test."""
    rng = random.Random(seed)
    by_source = {}
    for j in jobs:
        by_source.setdefault(j.get("source", "saved"), []).append(j["id"])
    out = set()
    for ids in by_source.values():
        ids = sorted(ids)
        rng.shuffle(ids)
        out.update(ids[: max(1, round(len(ids) * share))])
    return out
