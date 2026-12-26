#!/bin/sh
# Reproduce the finite run matrix with the same pre-release jar as the first spike.
set -eu

spike=$(CDPATH= cd "$(dirname "$0")" && pwd -P)
root=$(CDPATH= cd "$spike/../../../.." && pwd -P)
case $# in
    0) ;;
    *) echo "usage: $0" >&2; exit 2 ;;
esac
: "${DT_FV_JAVA_HOME:?set DT_FV_JAVA_HOME to the installed JDK}"
: "${DT_FV_TLC180:?set DT_FV_TLC180 to the TLC 1.8.0 pre-release jar}"
java="$(CDPATH= cd "$DT_FV_JAVA_HOME" && pwd -P)/bin/java"
jar="$(CDPATH= cd "$(dirname "$DT_FV_TLC180")" && pwd -P)/$(basename "$DT_FV_TLC180")"
hash=$(shasum -a 256 "$jar" | awk '{print $1}')
if [ "$hash" != 67f9575c3b9ef7a0787b1bded34812862ffe79d711298e5a75b1a77720b19928 ]; then
    printf 'Unexpected TLC jar SHA-256: %s\n' "$hash" >&2
    exit 2
fi

scratch=$(CDPATH= cd "${XDG_CACHE_HOME:-${TMPDIR:-/tmp}}" && pwd -P)
case "$scratch/" in
    "$root/"*) echo "The cache must be outside this worktree." >&2; exit 2 ;;
esac
out=$(mktemp -d "$scratch/domaintrail-cross-spike.XXXXXX")
printf 'Evidence directory: %s\n' "$out"
mkdir "$out/spec"
cp "$spike/CancelOrPay.tla" "$out/spec/"
cd "$out/spec"

{
    printf 'TLC jar SHA-256: %s\n' "$hash"
    "$java" -version
    printf 'Java launcher SHA-256: %s\n' "$(shasum -a 256 "$java" | awk '{print $1}')"
    python3 --version
    uname -srm
} >"$out/tools.log" 2>&1
cat "$out/tools.log"

failed=0
run() {
    label=$1 mode=$2 property=$3 direction=$4 plan=$5 expected=$6
    cfg="$label.cfg"
    log="$out/$label.log"
    cp "$spike/$mode.cfg" "$cfg"
    {
        printf 'CONSTANT TrackDirection = %s\nCONSTANT WitnessPlan <- %s\n' "$direction" "$plan"
        if [ "$property" != TypeOK ]; then printf 'INVARIANT %s\n' "$property"; fi
    } >>"$cfg"

    rc=0
    /usr/bin/time -p "$java" -Xmx2g -cp "$jar" tlc2.TLC -workers 2 \
        -metadir "$out/meta-$label" -dumpTrace json "$out/$label.json" \
        -config "$cfg" CancelOrPay.tla >"$log" 2>&1 || rc=$?
    printf '%s\t%s\n' "$label" "$rc" >>"$out/exits.tsv"
    printf '\n%s (exit %s)\n' "$label" "$rc"
    awk '/states generated, .* distinct states found/ && !/^Progress/ { print }
         /^real / || /Invariant .* is violated/ { print }' "$log"

    if [ "$rc" != "$expected" ] ||
        { [ "$expected" = 12 ] &&
            { ! grep -Fq "Invariant $property is violated." "$log" || [ ! -s "$out/$label.json" ]; }; } ||
        { [ "$expected" = 0 ] &&
            ! grep -Fq 'Model checking completed. No error has been found.' "$log"; }; then
        printf 'Unexpected result; see %s\n' "$log" >&2
        failed=1
    fi
}

run none-graph None TypeOK FALSE EmptyPlan 0
run atomic-safety Atomic CancelOrPay FALSE EmptyPlan 0
run split-graph Split TypeOK FALSE EmptyPlan 0

for order in O1 O2; do
    run "none-cancel-after-pay-$order" None "NoCancelAfterPay$order" TRUE EmptyPlan 12
    run "none-pay-after-cancel-$order" None "NoPayAfterCancel$order" TRUE EmptyPlan 12
    run "split-cancel-after-pay-$order" Split "NoCancelAfterPay$order" TRUE EmptyPlan 12
    run "split-pay-after-cancel-$order" Split "NoPayAfterCancel$order" TRUE EmptyPlan 12
done

for mode in None Atomic Split; do
    run "$mode-unique" "$mode" UniqueInvoiceOrder FALSE EmptyPlan 12
    run "$mode-coverage" "$mode" NoCoverage FALSE CoveragePlan 12
done

for mode in Atomic Split; do
    for order in O1 O2; do
        run "$mode-refuse-cancel-$order" "$mode" NoWitness FALSE "RefuseCancelPlan$order" 12
        run "$mode-refuse-pay-$order" "$mode" NoWitness FALSE "RefusePayPlan$order" 12
    done
done

run none-paid-void None NoWitness FALSE PaidVoidPlan 12
run atomic-paid-void Atomic NoWitness FALSE PaidVoidPlan 0
run split-paid-void Split NoWitness FALSE PaidVoidPlan 12

count=$(python3 "$spike/enumerate.py")
printf '\nIndependent enumeration: %s distinct states\n' "$count" | tee "$out/enumeration.log"
tlc_count=$(awk '/^[0-9]+ states generated, .* distinct states found/ { print $4 }' "$out/none-graph.log")
if [ "$count" != "$tlc_count" ]; then
    printf 'The unenforced graph count differs from TLC (%s).\n' "$tlc_count" >&2
    failed=1
fi
exit "$failed"
