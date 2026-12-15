# Prints the Python results that tests/cv_core.test.mjs compares with dist/cv-core.js.
import json, sys
sys.path.insert(0, sys.argv[1])
import cvtailor as cv
cases = json.load(sys.stdin)
out = []
for c in cases:
    form = cv.parse_master(c["tex"])
    res = {"form": form, "view": cv.master_view(form), "schema": cv.plan_schema(form),
           "messages": cv.build_messages(form, c["job"]), "plans": []}
    for p in c["plans"]:
        tailored, report = cv.apply_plan(form, p)
        opt = [cv.optimize(tailored, b) for b in (None, 12, 8, 5)]
        res["plans"].append({"tex": cv.render(tailored), "report": report,
                             "opt": [None if o is None else {"tex": cv.render(o["form"]), "cost": o["cost"], "value": o["value"]} for o in opt]})
    out.append(res)
print(json.dumps(out, ensure_ascii=False))
