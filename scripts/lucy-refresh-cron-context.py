#!/usr/bin/env python3
"""RETIRED — kept as a record of an experiment that backfired on a small model.

Injecting Lucy's own past replies as [RECENT FIRES] examples bloated the prompt
and fed a 4B model its prior (bad) outputs to copy. Disabled in favour of short
[LINK-REWRITE] prompts on a lean isolated agent. See docs/reminders-isolation.md.

---

Inject recent-fire history into Lucy's reminder cron payloads.

Reads ~/.openclaw/cron/jobs.json and, for each opted-in job (reminder
messages starting with [TO:USER]), prepends a [RECENT FIRES] block built
from that job's last 3 run summaries.

Original payload bodies are bootstrapped once into ~/.openclaw/cron/
payload-templates.json so we can regenerate without cascading the
[RECENT] block into itself.
"""

from __future__ import annotations

import fcntl
import json
import pathlib
import sys

OPENCLAW = pathlib.Path.home() / ".openclaw"
JOBS = OPENCLAW / "cron" / "jobs.json"
RUNS_DIR = OPENCLAW / "cron" / "runs"
TEMPLATES = OPENCLAW / "cron" / "payload-templates.json"

RECENT_HEADER = "[RECENT FIRES — do not repeat this phrasing]"
RECENT_FOOTER = "[/RECENT]"
OPT_IN_PREFIX = "[TO:USER]"
N_RECENT = 3


def load_templates() -> dict:
    if TEMPLATES.exists():
        return json.loads(TEMPLATES.read_text())
    return {}


def save_templates(t: dict) -> None:
    tmp = TEMPLATES.with_suffix(".tmp")
    tmp.write_text(json.dumps(t, indent=2))
    tmp.replace(TEMPLATES)


def strip_recent_block(body: str) -> str:
    """Remove any existing [RECENT FIRES] ... [/RECENT] block + trailing blank line."""
    if RECENT_HEADER not in body:
        return body
    head, _, rest = body.partition(RECENT_HEADER)
    _, _, after = rest.partition(RECENT_FOOTER)
    return (head + after).lstrip("\n")


def recent_summaries(job_id: str, n: int) -> list[str]:
    run_log = RUNS_DIR / f"{job_id}.jsonl"
    if not run_log.exists():
        return []
    lines = run_log.read_text().splitlines()
    out: list[str] = []
    for line in reversed(lines):
        try:
            entry = json.loads(line)
        except json.JSONDecodeError:
            continue
        if entry.get("status") != "ok":
            continue
        summary = (entry.get("summary") or "").strip()
        if not summary:
            continue
        out.append(summary)
        if len(out) >= n:
            break
    return out  # newest first


def build_message(template_body: str, summaries: list[str]) -> str:
    if not summaries:
        return template_body
    lines = [RECENT_HEADER]
    for s in summaries:
        s_one_line = s.replace("\n", " ").strip()
        lines.append(f'- "{s_one_line}"')
    lines.append(RECENT_FOOTER)
    lines.append("")
    lines.append(template_body)
    return "\n".join(lines)


def main() -> int:
    if not JOBS.exists():
        print(f"jobs.json not found at {JOBS}", file=sys.stderr)
        return 1

    templates = load_templates()
    changed_templates = False

    with JOBS.open("r+") as f:
        fcntl.flock(f.fileno(), fcntl.LOCK_EX)
        try:
            original_text = f.read()
            data = json.loads(original_text)
            jobs_updated = 0
            for job in data.get("jobs", []):
                job_id = job.get("id")
                payload = job.get("payload") or {}
                if payload.get("kind") != "agentTurn":
                    continue
                current_msg = payload.get("message", "")
                stripped = strip_recent_block(current_msg)

                if not stripped.startswith(OPT_IN_PREFIX):
                    continue

                if job_id not in templates:
                    templates[job_id] = stripped
                    changed_templates = True
                template_body = templates[job_id]

                if stripped != template_body:
                    # Template drift — payload was edited outside this script.
                    # Update template to current truth so we don't overwrite the edit.
                    templates[job_id] = stripped
                    template_body = stripped
                    changed_templates = True

                new_msg = build_message(template_body, recent_summaries(job_id, N_RECENT))
                if new_msg != current_msg:
                    payload["message"] = new_msg
                    jobs_updated += 1

            new_text = json.dumps(data, indent=2)
            if new_text != original_text:
                f.seek(0)
                f.write(new_text)
                f.truncate()
        finally:
            fcntl.flock(f.fileno(), fcntl.LOCK_UN)

    if changed_templates:
        save_templates(templates)

    print(f"refreshed {jobs_updated} job payload(s); tracking {len(templates)} template(s)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
