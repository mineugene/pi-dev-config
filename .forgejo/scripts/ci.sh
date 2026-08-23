#!/bin/sh
set -eu

root_dir=/var/lib/forgejo-runner/gcroots
results_dir=/tmp/ci-drvs/pi-dev-config

usage() {
    echo "usage: $0 {gitleaks|eval <key>|build-all <key>|coverage|all <key>}" >&2
    exit 2
}

take_lock() {
    # Host jobs can run with a minimal PATH that omits util-linux.
    flock_bin=flock
    if ! command -v flock >/dev/null 2>&1; then
        flock_bin=/run/current-system/sw/bin/flock
    fi
    # Each runner service has a private /tmp, so lock a directory they share.
    exec 9<"$root_dir"
    "$flock_bin" 9
}

run_just() {
    nix develop --no-write-lock-file --max-jobs 1 --cores 2 --command just "$@"
}

run_gitleaks() {
    nix run --max-jobs 1 --cores 2 .#gitleaks -- git --redact
}

run_eval() {
    key=$1
    dir=$results_dir/$key

    nix flake metadata
    # Evaluation holds several GiB until its process exits, and the runner has no
    # swap. Evaluation must exit before builds start.
    nix flake check --no-build --option allow-import-from-derivation false
    mkdir -p "$dir"
    nix eval --json .#checks.x86_64-linux --apply \
        'checks: {
            drvs = builtins.mapAttrs (_: check: check.drvPath) checks;
            names = builtins.attrNames (builtins.removeAttrs checks [ "fast" ]);
        }' > "$dir/eval.json"
}

build_check() {
    key=$1
    check=$2
    drv=$(node -e '
        const fs = require("fs");
        const [path, name] = process.argv.slice(1);
        const data = JSON.parse(fs.readFileSync(path, "utf8"));
        const drv = data.drvs[name];
        if (typeof drv !== "string") {
            console.error("unknown check: " + name);
            process.exit(1);
        }
        process.stdout.write(drv);
    ' "$results_dir/$key/eval.json" "$check")

    # Rooting each check's latest output keeps the runner cache warm across
    # garbage collection; roots live on the persistent runner volume.
    root=$root_dir/ci-pi-dev-config-$check
    nix build --max-jobs 1 --cores 2 --out-link "$root" --print-build-logs "$drv^*"
}

build_all() {
    key=$1
    names=$(node -e '
        const fs = require("fs");
        const data = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
        process.stdout.write(data.names.join("\n"));
    ' "$results_dir/$key/eval.json")
    for check in $names; do
        [ -n "$check" ] || continue
        build_check "$key" "$check"
    done
    run_just ci
}

run_coverage() {
    run_just install
    run_just ci-coverage
}

run_all() {
    key=$1
    run_gitleaks
    run_eval "$key"
    build_all "$key"
}

command=${1:-}
[ "$#" -gt 0 ] && shift
case "$command" in
    gitleaks)
        [ "$#" -eq 0 ] || usage
        take_lock
        run_gitleaks
        ;;
    eval)
        [ "$#" -eq 1 ] || usage
        take_lock
        run_eval "$1"
        ;;
    build-all)
        [ "$#" -eq 1 ] || usage
        take_lock
        build_all "$1"
        ;;
    coverage)
        [ "$#" -eq 0 ] || usage
        take_lock
        run_coverage
        ;;
    all)
        [ "$#" -eq 1 ] || usage
        take_lock
        run_all "$1"
        ;;
    *)
        usage
        ;;
esac
