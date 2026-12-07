"""Index runtime captures and add source-discovered surfaces to coverage."""

import json
from collections import defaultdict
from pathlib import Path

HERE = Path(__file__).resolve().parent
FEATURES = HERE.parents[1] / "ui" / "app" / "src" / "features"
LINKS = {
    "address": ("navigation", "address"),
    "downloads": ("pages", "downloads"),
    "extensions": ("pages", "extensions"),
    "gallery": ("pages", "gallery"),
    "history": ("pages", "history"),
    "newtab": ("navigation", "new-tab"),
    "notes": ("pages", "notes"),
    "onboarding": ("onboarding", "welcome"),
    "settings": ("pages", "settings"),
    "sidebar": ("chrome", "shell"),
    "source": ("pages", "source"),
    "tabs": ("menus", "tab"),
    "tasks": ("pages", "tasks"),
    "time": ("pages", "time"),
    "webext": ("pages", "extensions"),
    "welcome": ("onboarding", "welcome"),
    "work": ("pages", "work"),
}


def write(name, data):
    (HERE / name).write_text(
        json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )


def main():
    rows = json.loads((HERE / "runtime-evidence.json").read_text(encoding="utf-8"))
    captures = defaultdict(list)
    for row in rows:
        captures[row["id"], row["component"]].append(row)

    surfaces = []
    for feature in sorted(FEATURES.iterdir()):
        if not feature.is_dir():
            continue
        evidence = captures.get(LINKS.get(feature.name), [])
        status = "partially inspected" if any(r["screenshot"] for r in evidence) else "source only"
        if feature.name == "work" and evidence and not any(r["screenshot"] for r in evidence):
            status = "unreachable in Work-off build"
        surfaces.append({
            "id": feature.name,
            "source": feature.relative_to(HERE.parents[1]).as_posix(),
            "status": status,
            "screenshots": [r["screenshot"] for r in evidence if r["screenshot"]],
            "sourceComponents": [
                component.relative_to(HERE.parents[1]).as_posix()
                for component in sorted(feature.rglob("*.svelte"))
                if "tests" not in component.relative_to(feature).parts
            ],
        })
    write("surface-inventory.json", surfaces)
    write("interaction-inventory.json", [
        {"id": row["id"], "component": row["component"], "steps": row["method"],
         "status": row["status"], "screenshot": row["screenshot"]}
        for row in rows
    ])
    write("state-inventory.json", [
        {"id": row["id"], "component": row["component"], "state": row["state"],
         "status": row["status"], "viewport": (row["snapshot"] or {}).get("viewport"),
         "screenshot": row["screenshot"]}
        for row in rows
    ])


if __name__ == "__main__":
    main()
