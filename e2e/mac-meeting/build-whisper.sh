#!/bin/bash
set -euo pipefail
work="$RUNNER_TEMP/mac-meeting"
# Homebrew no longer provides Intel bottles; compile the MIT implementation directly.
git clone --depth 1 --branch v1.8.2 https://github.com/ggml-org/whisper.cpp "$work/whisper.cpp"
test "$(git -C "$work/whisper.cpp" rev-parse HEAD)" = 4979e04f5dcaccb36057e059bbaed8a2f5288315
cmake -S "$work/whisper.cpp" -B "$work/whisper-build" -DGGML_METAL=OFF -DWHISPER_BUILD_TESTS=OFF
cmake --build "$work/whisper-build" --config Release --target whisper-cli --parallel 4
curl --fail --location --retry 2 --max-time 180 \
  https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.en.bin \
  --output "$work/ggml-small.en.bin"
# Keep the small model for Stage A, but meet the real desktop upload deadline on CPU.
curl --fail --location --retry 2 --max-time 180 \
  https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.en.bin \
  --output "$work/ggml-base.en.bin"
echo "$work/whisper-build/bin" >> "$GITHUB_PATH"
