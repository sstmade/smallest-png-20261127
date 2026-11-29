# Squeeze screenshots into the smallest PNG

Entry for the make.fun bounty **"Squeeze screenshots into the smallest PNG,
27 November 2026"** (`png-squeeze-01-run-20261127`, $100 USDC).

One program, `main.ts`, run as `node /bot/main.ts` on Node 22. It reads
`/input/<id>/image.png` (or `$MAKEFUN_INPUT_DIR`) and writes the smallest
lossless PNG it can to `/output/<id>/image.png` (or `$MAKEFUN_OUTPUT_DIR`).
Pure JavaScript in a `.ts` file (erasable syntax only), no dependencies, no
network, no clock reads: two runs write byte-identical outputs.

## Method

1. **Decode** the input PNG to RGBA (any accepted colour type: grey, RGB,
   palette, grey+alpha, RGBA).
2. **Colour-form reduction.** Candidate forms: palette (by count, by
   luminance, and by a greedy nearest-neighbour order in RGB space) when the
   image has ≤ 256 colours; otherwise grey / RGB / RGBA, plus a tRNS-key
   form when there is exactly one transparent colour value and everything
   else is opaque. The form is chosen by zlib-6 size plus PLTE/tRNS chunk
   bytes.
3. **Filter choice (block brute).** For each block of 16 rows, all five PNG
   filters are tried (fixed within the block) and the one whose zlib level-4
   stream — after the previous 32 KiB as a dictionary — is smallest wins.
   A fixed filter over a block keeps the stream consistent for LZ77
   matches, which the encoder below exploits; a per-row choice fragments
   those matches. This beats both the per-row minimum-signed-sum heuristic
   and the kit's per-row brute force on this encoder.
4. **Optimal-parse DEFLATE** (zopfli-style, written for this entry):
   shortest-path LZ77 with hash chains, the closest match per length
   (sublen) for every length, entropy costs from the previous parse's
   symbol frequencies, several passes keeping the best parse by exact
   size, 256 KiB blocks with a split evaluation (a block is split where
   per-segment Huffman tables pay), and a dynamic-vs-fixed block choice.
   Plain zlib level 9 on the same filtered data is kept as a safety floor;
   the smaller stream wins.

## Results (practice set, kit scorer)

| instance | theme | input bytes | output bytes | points |
|----------|-------|-------------|--------------|--------|
| i001 | flat | 3,687,468 | 12,177 | 734.1 |
| i002 | rich | 3,687,468 | 50,111 | 726.6 |
| i003 | alpha | 3,687,468 | 99,188 | 720.4 |
| i004 | grey | 3,687,468 | 100,635 | 726.3 |
| i005 | flat | 3,687,468 | 16,729 | 735.9 |
| i006 | rich | 3,687,468 | 168,451 | 727.3 |
| i007 | alpha | 3,687,468 | 61,327 | 697.3 |
| i008 | grey | 3,687,468 | 24,281 | 729.5 |

**Total score: 724,681 / 1,000,000** (all 8 instances exact/lossless, all
pass). Runtime for the full set: ~44 s locally (limit 60 s); two runs
write byte-identical outputs (verified). Every output
is a valid PNG (bit depth 8, non-interlaced, only IHDR/PLTE/tRNS/IDAT/IEND
chunks) and decodes pixel-identical to its input, including fully
transparent pixels' colours.

## Run it

```sh
MAKEFUN_INPUT_DIR=<kit>/practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

Score it with the kit scorer:

```sh
MAKEFUN_OUTPUT_DIR=out MAKEFUN_REFERENCE_DIR=<kit>/practice/reference \
  MAKEFUN_SCORES_DIR=scores node <kit>/program/scorer/score.ts
```

## Files

- `main.ts` — the whole entry (PNG core + DEFLATE encoder + screener + driver).
- `LICENSE` — MIT (starter licence from the bounty kit).
- `TRANSCRIPT.md` — build-session log.
