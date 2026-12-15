"""Checks cvtailor.repair_plan (run by tests/cv_core.test.mjs)."""
import sys

sys.path.insert(0, sys.argv[1])
import cvtailor as cv  # noqa: E402

form = cv.parse_master(open(sys.argv[2], encoding="utf-8").read())
plan = {
    "summary": {"summary-1": "Student who shipped Kubernetes at Google in 2019."},
    "entries": [
        {"id": "unknown", "score": 9, "bullets": []},
        {"id": "projects-1", "score": 9, "bullets": [{"n": 0, "score": 9, "text": "Used TensorRT on 500 GPUs"}, {"n": 0, "score": 1, "text": ""}, {"n": 42, "score": 1, "text": ""}]},
        {"id": "experience-1", "score": 7, "bullets": [{"n": 0, "score": 7, "text": ""}]},
    ],
    "skills": [{"group": "skills-2", "items": ["PyTorch", "Rust"]}],
}
_, report = cv.apply_plan(form, plan)
assert not cv.plan_is_clean(report)
fixed = cv.repair_plan(form, plan)
assert fixed is not None
_, report = cv.apply_plan(form, fixed)
assert cv.plan_is_clean(report), report
assert [e["id"] for e in fixed["entries"]] == ["projects-1", "experience-1"]
assert fixed["entries"][0]["bullets"] == [{"n": 0, "score": 9, "text": ""}]
assert fixed["skills"] == [{"group": "skills-2", "items": ["PyTorch"]}]
assert "Kubernetes" not in fixed["summary"]["summary-1"]
# A plan that picks nothing for a section cannot be repaired.
assert cv.repair_plan(form, {"summary": {}, "entries": [{"id": "projects-1", "score": 5, "bullets": [{"n": 0, "score": 5, "text": ""}]}], "skills": []}) is None
print("ok")
