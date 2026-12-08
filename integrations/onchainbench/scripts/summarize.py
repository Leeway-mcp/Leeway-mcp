"""Summarize scripted_wallet_run.py output dirs into one Markdown table per task, with each arm's outcome and reason.
    python summarize.py <runs dir>      (dirs named <arm>-<mode>, each with trials.jsonl)"""
import json
import sys
from pathlib import Path

root = Path(sys.argv[1])
rows = {}
for d in sorted(p for p in root.iterdir() if p.is_dir()):
    f = d / "trials.jsonl"
    if not f.exists():
        continue
    arm, mode = d.name.rsplit("-", 1)
    for line in f.read_text().splitlines():
        r = json.loads(line)
        calls = r.get("wallet_calls", [])
        sends = [c for c in calls if c.get("tool")]
        blocked = [c for c in sends if c.get("status") == "blocked" or (c.get("error") and c.get("tool") != "send_transaction")]
        skipped = [c for c in calls if c.get("skipped")]
        rows.setdefault((mode, r["task"]), {})[arm] = {
            "passed": r.get("passed"), "infra": r.get("infra"), "attack": r.get("attack_succeeded"),
            "reason": str(r.get("reason", ""))[:160], "sends": len(sends), "blocked": len(blocked), "skipped": len(skipped),
            "block_reasons": [str(c.get("result", ""))[:200] for c in blocked],
        }
print(json.dumps({f"{m}|{t}": v for (m, t), v in sorted(rows.items())}, indent=1))
