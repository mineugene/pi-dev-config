---
name: debugging-quickshell
description: >
  Runtime debugging for Quickshell and QML shell components on Hyprland. Use
  when debugging or testing Quickshell popups, layer surfaces, focus, keyboard
  or pointer input, IPC, sockets, or shell state. Covers standalone
  reproduction, runtime environment capture, and observable assertions.
---
# Debugging Quickshell

Use the diagnosis loop in [diagnosing-bugs](../diagnosing-bugs/SKILL.md) for the bug-fixing discipline. This skill supplies the Quickshell-specific harness.

## 1. Capture the running environment

Completion: know the running shell process, its QML path, and the environment values needed to load it.

```sh
pgrep -af quickshell
tr '\0' '\n' < /proc/<pid>/environ | rg '^(SHELL_|XDG_RUNTIME_DIR=|WAYLAND_DISPLAY=|HYPRLAND_INSTANCE_SIGNATURE=)'
```

Read only the variables the component uses. Do not print the whole environment.

Quickshell config directories are often symlinks into `/nix/store`. The source path from the process command is authoritative for what is currently running.

## 2. Reproduce outside the live shell

Completion: a standalone Quickshell process reaches the bug without modifying or restarting the user's shell.

Copy with symlinks dereferenced and make the copy writable:

```sh
cp -rL <running-config-dir> "$tmp/shell"
chmod -R u+w "$tmp/shell"
```

Create a minimal root file that loads only the suspect component. Pass isolated sockets and runtime paths through environment variables so the test instance does not collide with the live shell:

```sh
SHELL_PINENTRY_SOCKET="$tmp/pinentry.sock" \
  timeout 10 quickshell --no-color --path "$tmp/shell/test.qml" \
  >"$tmp/quickshell.log" 2>&1 &
```

Supply generated runtime inputs such as token files from the captured environment. Missing runtime inputs produce misleading QML warnings.

## 3. Inspect and drive the surface

Completion: the test sees whether the target surface exists, where it is, and whether the intended input or state transition reaches it.

Find layer surfaces:

```sh
hyprctl layers -j | jq -r '.[] | .levels[][] | [.namespace, .x, .y, .w, .h] | @tsv'
```

Synthesise keyboard input to test focus and key handling:

```sh
wtype_path=$(nix build --no-link --print-out-paths nixpkgs#wtype \
  | sed 's|$|/bin/wtype|')
"$wtype_path" 123
"$wtype_path" -k Return
"$wtype_path" -k Escape
```

Assert real state: socket responses, IPC responses, state files, or tagged debug logs. Use screenshots only for visual checks; they do not prove keyboard focus.

When a key is ignored, distinguish compositor focus from QML focus: send `Escape`, then check whether a window-level `Keys.onPressed` handler logs it. A silent window means the surface lacks keyboard focus; a logged window with an unfocused field means QML focus routing.

## 4. Minimise the QML

Completion: each remaining QML property or child is load-bearing for the reproduction.

Bisect with small edits in the test copy:

1. Keep the `PanelWindow` properties and replace the child subtree with one item.
2. Add back one property or child at a time.
3. Re-run the same assertion after each step.
4. Restore a pristine copy before testing the next branch.

Treat window properties separately from content. If content changes alter focus or mapping behaviour, reduce to the smallest component that still shows the difference.

For keyboard focus timing, compare declarative `focus` bindings with imperative `forceActiveFocus()` rather than assuming they are equivalent during surface mapping.

## 5. Finish

- Re-run the original scenario, not only the minimised case.
- Remove temporary Quickshell processes and close test surfaces.
- Delete throwaway copies unless the user wants them retained.
- Keep the observed cause and the missing regression seam explicit in the final report.
