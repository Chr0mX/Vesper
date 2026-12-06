#!/usr/bin/env bash
# Rebuilds the tiny iOS Mach-O fixtures used by the signer tests (Linux: clang + ld64.lld 18 + llvm-lipo).
# Outputs are committed gzipped so tests also run on Windows without a toolchain.
set -euo pipefail
cd "$(dirname "$0")"
T=$(mktemp -d)
CC="clang -target arm64-apple-ios14.0 -c -O1"
LD="ld64.lld-18 -arch arm64 -platform_version ios 14.0 17.0 -L. -lSystem"
$CC main.c -o "$T/main.o"
$CC tweak.c -o "$T/tweak.o"
clang -target x86_64-apple-ios14.0-simulator -c -O1 tweak.c -o "$T/tweak_x.o"
# Main executable without a code signature (signer must add LC_CODE_SIGNATURE)
$LD -no_adhoc_codesign -execute -e _main "$T/main.o" -o "$T/TestApp"
# Same executable with an ad-hoc signature (signer must reuse/replace it)
$LD -adhoc_codesign -execute -e _main "$T/main.o" -o "$T/TestAppAdhoc"
# Framework-style dylib and a tweak dylib; fat tweak with arm64 + x86_64 (simulator slice, structure test only)
$LD -no_adhoc_codesign -dylib -install_name @rpath/Helper.framework/Helper "$T/tweak.o" -o "$T/Helper"
$LD -no_adhoc_codesign -dylib -install_name @rpath/TestTweak.dylib "$T/tweak.o" -o "$T/TestTweak"
ld64.lld-18 -arch x86_64 -platform_version ios-simulator 14.0 17.0 -L. -lSystem -no_adhoc_codesign -dylib \
  -install_name @rpath/TestTweak.dylib "$T/tweak_x.o" -o "$T/TestTweak_x"
llvm-lipo-18 -create "$T/TestTweak" "$T/TestTweak_x" -output "$T/TestTweakFat"
for f in TestApp TestAppAdhoc Helper TestTweak TestTweakFat; do gzip -9n < "$T/$f" > "$f.bin.gz"; done
rm -rf "$T"
