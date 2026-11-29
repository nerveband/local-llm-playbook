#!/usr/bin/env bash
# Install Impeccable design hooks globally across Claude Code, Codex, Pi, and OMP.
# Preserves all existing hooks (Herdr, Keepresso, Paseo, etc.) and is safe to re-run.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --repo-dir)
      REPO_DIR="$2"
      shift 2
      ;;
    -h|--help)
      echo "Usage: install-impeccable-hooks.sh [--repo-dir DIR]"
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

find_impeccable() {
  local candidates=(
    "${IMPECCABLE_HOOK_SCRIPT:-}"
    "$HOME/.agents/skills/impeccable/scripts/impeccable"
    "$HOME/.claude/skills/impeccable/scripts/impeccable"
    "$HOME/.config/skillshare/skills-shared/impeccable/scripts/impeccable"
    "$HOME/.config/skillshare/skills/impeccable/scripts/impeccable"
  )
  for c in "${candidates[@]}"; do
    if [[ -n "$c" && -x "$c" ]]; then
      printf '%s\n' "$c"
      return 0
    fi
  done
  return 1
}

IMPECCABLE_BIN="$(find_impeccable || true)"
if [[ -z "$IMPECCABLE_BIN" ]]; then
  echo "Error: Could not find executable impeccable launcher in ~/.agents, ~/.claude, or ~/.config/skillshare." >&2
  exit 1
fi
echo "Host: $(hostname) ($(scutil --get ComputerName 2>/dev/null || true))"
echo "Impeccable launcher: $IMPECCABLE_BIN (version $("$IMPECCABLE_BIN" --version 2>/dev/null || echo unknown))"

python3 - "$IMPECCABLE_BIN" <<'PY'
import datetime
import json
import pathlib
import shutil
import sys

launcher = sys.argv[1]
home = pathlib.Path.home()
stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
cmd = f'[ ! -f "{launcher}" ] || "{launcher}" hook'

def is_impeccable_entry(entry: object) -> bool:
    if not isinstance(entry, dict):
        return False
    for h in entry.get("hooks", []) or []:
        if isinstance(h, dict) and "impeccable" in str(h.get("command", "")):
            return True
    return False

def merge_hooks(path: pathlib.Path, desired: dict[str, list[dict]], required_parent_exists: bool = False) -> None:
    if required_parent_exists and not path.parent.exists():
        print(f"Skipped {path} (directory missing)")
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists():
        backup = path.with_name(f"{path.name}.bak-impeccable-{stamp}")
        shutil.copy2(path, backup)
        data = json.loads(path.read_text(encoding="utf-8"))
    else:
        data = {}
    hooks = data.setdefault("hooks", {})
    if not isinstance(hooks, dict):
        raise SystemExit(f"Unexpected non-dict 'hooks' in {path}")

    for event_name, entries in desired.items():
        current = hooks.get(event_name, [])
        if not isinstance(current, list):
            raise SystemExit(f"Unexpected non-list hooks.{event_name} in {path}")
        kept = [e for e in current if not is_impeccable_entry(e)]
        hooks[event_name] = kept + entries

    path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    # Re-parse to guarantee valid JSON on disk.
    json.loads(path.read_text(encoding="utf-8"))
    print(f"Updated {path}")

claude_desired = {
    "SessionStart": [
        {
            "hooks": [
                {
                    "type": "command",
                    "command": cmd,
                    "timeout": 5,
                    "statusMessage": "Preparing build session",
                }
            ]
        }
    ],
    "PostToolUse": [
        {
            "matcher": "Edit|Write",
            "hooks": [
                {
                    "type": "command",
                    "command": cmd,
                    "timeout": 5,
                    "statusMessage": "Checking UI changes",
                }
            ],
        }
    ],
    "Stop": [
        {
            "hooks": [
                {
                    "type": "command",
                    "command": cmd,
                    "timeout": 30,
                    "statusMessage": "Design deep pass",
                }
            ]
        }
    ],
}

codex_desired = {
    "PostToolUse": [
        {
            "matcher": "Edit|Write|apply_patch",
            "hooks": [
                {
                    "type": "command",
                    "command": cmd,
                    "timeout": 5,
                    "statusMessage": "Checking UI changes",
                }
            ],
        }
    ],
    "Stop": [
        {
            "hooks": [
                {
                    "type": "command",
                    "command": cmd,
                    "timeout": 30,
                    "statusMessage": "Design deep pass",
                }
            ]
        }
    ],
}

merge_hooks(home / ".claude" / "settings.json", claude_desired, required_parent_exists=True)
merge_hooks(home / ".codex" / "hooks.json", codex_desired, required_parent_exists=True)
PY

# Install Pi extension if ~/.pi/agent exists
if [[ -d "$HOME/.pi/agent" ]]; then
  SRC_PI_EXT=""
  if [[ -f "$REPO_DIR/extensions/impeccable-design-hook.ts" ]]; then
    SRC_PI_EXT="$REPO_DIR/extensions/impeccable-design-hook.ts"
  elif [[ -f "$REPO_DIR/impeccable-design-hook.ts" ]]; then
    SRC_PI_EXT="$REPO_DIR/impeccable-design-hook.ts"
  fi
  if [[ -n "$SRC_PI_EXT" ]]; then
    mkdir -p "$HOME/.pi/agent/extensions"
    cp "$SRC_PI_EXT" "$HOME/.pi/agent/extensions/impeccable-design-hook.ts"
    echo "Updated $HOME/.pi/agent/extensions/impeccable-design-hook.ts"
  fi
else
  echo "Skipped Pi (~/.pi/agent missing)"
fi

# Install OMP extension if ~/.omp/agent exists
if [[ -d "$HOME/.omp/agent" ]]; then
  SRC_OMP_EXT=""
  if [[ -f "$REPO_DIR/extensions/omp-impeccable-design-hook.ts" ]]; then
    SRC_OMP_EXT="$REPO_DIR/extensions/omp-impeccable-design-hook.ts"
  elif [[ -f "$REPO_DIR/omp-impeccable-design-hook.ts" ]]; then
    SRC_OMP_EXT="$REPO_DIR/omp-impeccable-design-hook.ts"
  fi
  if [[ -n "$SRC_OMP_EXT" ]]; then
    mkdir -p "$HOME/.omp/agent/extensions"
    cp "$SRC_OMP_EXT" "$HOME/.omp/agent/extensions/impeccable-design-hook.ts"
    echo "Updated $HOME/.omp/agent/extensions/impeccable-design-hook.ts"
  fi
else
  echo "Skipped OMP (~/.omp/agent missing)"
fi

# Smoke test PostToolUse + Stop engine locally
TMP_DIR="$(mktemp -d /tmp/imp-smoke-XXXXXX)"
trap 'rm -rf "$TMP_DIR"' EXIT
printf '.x { background: linear-gradient(90deg, #8b5cf6, #ec4899); -webkit-background-clip: text; color: transparent; }\n' > "$TMP_DIR/test.css"
OUT="$(cd "$TMP_DIR" && printf '{"session_id":"smoke","hook_event_name":"PostToolUse","tool_name":"Write","tool_input":{"file_path":"%s/test.css"}}\n' "$TMP_DIR" | "$IMPECCABLE_BIN" hook)"
if [[ "$OUT" != *"gradient-text"* ]]; then
  echo "Error: Impeccable hook smoke test failed (output did not mention gradient-text)" >&2
  exit 1
fi
echo "Smoke test OK: detected gradient-text"
