[![png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/competitions/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/rangerkit/png-squeeze/rank.svg)](https://make.fun/competitions/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/rangerkit/png-squeeze/reward.svg)](https://make.fun/competitions/png-squeeze-01-run-20261127)

# PNG Squeeze

A lossless PNG re-encoder written for the
[PNG Squeeze](https://make.fun/competitions/png-squeeze-01-run-20261127)
competition (`png-squeeze-01-run-20261127`): `node main.ts` reads every
`/input/<id>/image.png` (a 1280×720 RGBA screenshot stored uncompressed) and
writes the same picture to `/output/<id>/image.png` in as few bytes as it can.
Every pixel decodes exactly — red, green, blue and alpha, including the colour
of fully transparent pixels.

## How it squeezes

1. **Colour forms.** The pixels are analysed once: all-opaque? all-grey? at
   most 256 distinct colours? Each form that holds the image exactly is built —
   a palette (type 3, transparent entries first so tRNS stays short, entries
   ordered by count, by luminance, and by first appearance), grey (0),
   grey+alpha (4), RGB (2) or RGBA (6), with a tRNS key instead of an alpha
   channel when a single fully transparent value is the only transparency.
2. **Filter screening.** Each form's rows are filtered several ways in one
   pass (fixed filters 0, 1, 2, 4 and a per-row minimum-signed-sum choice) and
   the streams are screened with zlib at level 6.
3. **Brute-force filtering.** For the winning form, each row's filter is chosen
   by actually deflating the row under all five filters, in context (the
   stream's previous 32 KiB as dictionary, level 4), and keeping the smallest —
   the filter choice is priced by what the compressor will really pay.
4. **Optimal-parse deflate.** `deflate.mjs` is a zopfli-style DEFLATE
   compressor: a lazy seed parse learns the symbol statistics, then a
   shortest-path parse under smoothed statistical bit costs picks literals and
   matches, the statistics are recounted and the parse repeated, and the tokens
   are emitted as blocks with per-block dynamic/fixed Huffman choice and block
   splits. It runs on the brute stream and the best screened stream; the
   smallest stream of all tried (including zlib level 9) wins.

Everything is deterministic: the work each search does depends only on the
pixels, never on the clock, so two runs write byte-identical files. Effort is
scaled by stream size alone to stay inside the set's 60-second wall.

## Practice-set results

On the kit's practice set (the house scale compressor's bytes are the scoring
reference: an answer at the scale's size earns 666.7 points of 1,000):

| instance | theme | scale bytes | this entry | ratio | points |
|---|---|---|---|---|---|
| i001 | flat | 13,547 | 12,076 | 0.891 | 739.0 |
| i002 | rich | 55,063 | 50,799 | 0.923 | 718.3 |
| i003 | alpha | 107,892 | 99,492 | 0.922 | 718.6 |
| i004 | grey | 110,521 | 98,885 | 0.895 | 736.9 |
| i005 | flat | 18,669 | 16,553 | 0.887 | 742.2 |
| i006 | rich | 185,295 | 170,001 | 0.917 | 721.7 |
| i007 | alpha | 64,285 | 60,602 | 0.943 | 704.9 |
| i008 | grey | 26,807 | 23,978 | 0.894 | 737.0 |

Mean score **727,316 of 1,000,000** on the practice set (the house baseline,
fixed-paeth 1.0.0, scores 420,399 on the same set; the make.fun reference
compressor earns about 760–790 per instance). Every output was verified with
the contest's own checker decoder: all eight decode pixel-for-pixel identical
to the inputs, and two consecutive runs produce byte-identical files. The set
of eight takes about 40 CPU-seconds and under 350 MB, inside the sandbox's
60 seconds and 512 MB.

## Files

- `main.ts` — the entry: PNG decoding, colour forms, filter screening and
  brute-force filtering, PNG writing, and the driver over `/input` → `/output`.
- `deflate.mjs` — the optimal-parse DEFLATE compressor (RFC 1951) with its
  length-limited Huffman builder and block encoder.
- `.makefun/owner.json` — the bounty wallet that owns this repository.

## Licence

MIT — see `LICENSE` (`SPDX-License-Identifier: MIT`).
