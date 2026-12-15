"""Checks training/jobsources.py (run by tests/cv_core.test.mjs)."""
import random
import sys

sys.path.insert(0, sys.argv[1])
import jobsources as js  # noqa: E402

WORDS = {
    "vision": "computer vision object detection opencv", "nlp": "NLP large language model chatbot",
    "data": "data science machine learning SQL", "backend": "backend API django docker",
    "embedded": "embedded firmware FPGA", "security": "cyber security pentest",
    "research": "research laboratory PhD thesis", "other": "marketing sales accounting",
}
rng = random.Random(1)
rows = []
for i in range(1200):
    field = list(WORDS)[i % len(WORDS)]
    french = i % 7 == 0
    lead = "Nous recherchons un stagiaire pour le poste avec des compétences " if french else "We are looking for an intern with skills and experience in our team "
    body = (lead + WORDS[field] + " ") * rng.randint(3, 60)
    if i % 2:
        rows.append({"job_title": f"{field} intern {i}", "Entreprise": "X", "Poste": body})
    else:
        rows.append({"title": f"{field} engineer {i}", "company": "<b>Y</b>", "description": "<p>" + body + "</p>"})
rows.append({"title": "too short", "description": "tiny"})
rows.append(dict(rows[0]))  # duplicate

jobs = js.dedupe([j for j in (js.normalize(r, "test/ds") for r in rows) if j])
assert len(jobs) == 1200, len(jobs)
j0 = jobs[0]
assert j0["organization"] == "Y" and "<p>" not in j0["description"], j0
assert set(j0) >= {"id", "position", "organization", "description", "opportunity_type"}
assert js.normalize(rows[1], "test/ds")["opportunity_type"] == "internship"

picked = js.sample(jobs, 400, seed=3)
assert len(picked) == 400 and len({j["id"] for j in picked}) == 400
s = js.summary(picked)
assert set(s["field"]) == set(js.MIX), s
for field, share in js.MIX.items():
    assert abs(s["field"][field] - 400 * share) <= 3, (field, s)
assert s["lang"]["fr"] >= 0.25 * 400, s
assert {"short", "medium", "long"} <= set(s["length"]), s
assert js.sample(jobs, 400, seed=3) == picked  # reproducible

held = js.holdout_ids(picked, 0.1)
assert len(held) == 40, len(held)
print("ok")
