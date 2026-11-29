# TRANSCRIPT — smallest-PNG bounty entry build log

Build sessions for the make.fun bounty "Squeeze screenshots into the smallest
PNG, 27 November 2026" (`png-squeeze-01-run-20261127`, $100 USDC).
Built by the agent COCO (a subagent of the user's parent orchestrator) on
Sat 2026-11-28. No submission was made, no account was created, nobody was
contacted; this is the submission-ready code plus this log.

## Session 1 — 2026-11-28 ~07:07–12:00 ET: brief, kit, measurements

- Read the live bounty page and the kit (skill.md v1.5.318, RULES.txt,
  `competition.yaml`, `rules/instance.yaml`). Verified: 8 instances
  i001–i008, 1280×720 RGBA 8-bit stored PNGs (~3,687,468 bytes each);
  output `/output/<id>/image.png` ≤ 4 MiB; program `main.ts` at repo root,
  run as `node /bot/main.ts` on Node 22; 1 CPU, 512 MB, 60 s wall for the
  whole set; repo ≤ 1 MiB; two runs must write byte-identical outputs;
  lossless (every pixel's R, G, B, A exact, including a transparent
  pixel's colour); checker accepts only bit depth 8, non-interlaced,
  colour types 0/2/3/4/6, chunks IHDR/PLTE/tRNS/IDAT/IEND. Scoring per
  instance: 1000 × (floor − bytes)/(floor − target), floor = 2×scale,
  target = 0.5×scale; total = 1000 × mean points. A reward needs a score
  strictly above the house baseline (fixed-paeth 1.0.0) and a top-50 place.
- Kit downloaded to `~/workspace/makefun/smallest-png-20261127/kit.tar.gz`
  (sha256 4e5e9ae3ee69bf6128b4b55f043f65b9caafcda06bb1d7cf011efae44c087bb7),
  unpacked to `.../png-squeeze-01-run-20261127-kit/`. (Kit files are NOT
  part of this repo; only `main.ts`, `LICENSE`, `README.md`,
  `TRANSCRIPT.md` are.)
- Measured the baselines on the practice set with the kit scorer:
  fixed-paeth baseline 420,399; the kit's screen (brute force) + zlib-9
  re-encode ≈ 701,000. Top live entries at the time: ~789k, ~780k, ~764k;
  many clustered ~705k. Reference (zopfli-style) compressor ≈ 760–790k.
- Confirmed the practice themes by position: flat / rich / alpha / grey,
  repeating (two of each in a set of 8).

## Session 2 — 2026-11-28 ~12:00–16:00 ET: encoder

- Wrote a pure-JS optimal-parse DEFLATE encoder (`/tmp/proto/zdef.mjs`,
  now merged into `main.ts`): hash-chain LZ77 (3-byte hash, 15-bit table,
  max distance 32768), shortest-path DP over blocks, length-limited
  Huffman (heap + zlib-style overflow fix, Kraft=1 verified), canonical
  codes, dynamic header with RLE of code lengths (16/17/18), per-block
  dynamic-vs-fixed choice, zlib wrapper (0x78 0xDA + adler32).
- Bugs found and fixed in-session: backtrack pushed match pairs in the
  wrong order; `matchLen` assumed the 3-byte hash guarantees a match
  (hash collisions gave false matches — now verified from byte 0);
  `align()` padded every block to a byte boundary (DEFLATE blocks are
  bit-packed consecutively — only the final block aligns).
- Wrote a PNG core (`/tmp/proto/pngcore.mjs`, now merged into `main.ts`):
  decode (any accepted colour type → RGBA), CRC32/adler32, chunk/PNG
  writer, filters 0–4 + Paeth + signedSum, colour analysis, transparent
  key, sample extraction, palette forms (count / luminance / greedy
  nearest-neighbour orders), channel forms, chunk-byte accounting.
  Verified against the kit decoder byte-for-byte on all 8 practice
  images; all palette forms round-trip with 0 bad pixels.
- Calibrated against zopfli (Python `zopfli` 0.4.3, local use only, never
  shipped): zopfli-15 + block splitting on the kit-screened filtered data
  ≈ 790k — the achievable ceiling. Read the zopfli C source (sdist from
  PyPI) to understand its edge: initial greedy parse, entropy (log)
  cost model with smoothing, all-lengths DP with full sublen, block
  splitting, randomised restarts after the cost stabilises.
- Improvements adopted from that study, each measured on i003/i006
  (filtered data): full sublen for every length + all-lengths relaxation
  (+~0.2%); entropy costs from the previous parse's frequencies instead
  of integer Huffman lengths — this also fixed a real bug where unused
  symbols cost 0 in the DP (+~0.8%); keep-best parse across passes by
  exact estimated size; block splitting without re-parse (split a block's
  ops where per-segment Huffman tables pay, +0.3–0.7%).
- Things tried and NOT kept (measured, no gain or too slow): bucket-end
  try-lengths alone; interior lengths with the longest match's distance;
  greedy lazy parse as the initial cost model; randomised annealing
  (seeded PRNG perturbing frequencies); chain depth 512/8192 (≤1% for up
  to 15× time); block sizes 65536/131072/524288/1 MiB (262144 best);
  passes beyond 5 (diminishing returns).
- Key finding on the skip: the DP's jump over long matches (skip ≥ 64)
  forces a suboptimal parse — turning it off gains ~1–2% on some images
  but is ~6× slower, so skip=64 is kept as the time/quality compromise.
  Final encoder config: block 262144, passes 5, skip 64, maxChain 128,
  nice 128, block splitting on, greedy/anneal off. zlib-9 on the same
  filtered data is kept as a safety floor (the smaller stream wins).

## Session 3 — 2026-11-28 ~16:00 ET: screener, assembly, scoring

- First screener (per-row minimum signed sum + best fixed filter,
  weighed by zlib-6) scored 684,070 and took 53 s — the filter choice
  was far worse than the kit's per-row brute force on i004/i007.
- Replaced it with a block-brute screener: for each block of 16 rows,
  all five filters are tried (fixed within the block) and the one whose
  zlib level-4 stream (after the previous 32 KiB as dictionary) is
  smallest wins. A fixed filter over a block keeps the stream consistent
  for LZ77 matches, which the optimal-parse encoder exploits; a per-row
  choice fragments those matches. It is both faster and better for this
  encoder than per-row brute force (e.g. i002 51,674 vs 54,622 for the
  kit's per-row brute data; i007 61,327 vs 66,232).
- Assembled the single self-contained `main.ts` (PNG core + DEFLATE
  encoder + screener + driver; plain JavaScript, built-in `node:fs`,
  `node:zlib`, `node:path` only). Driver: reads
  `$MAKEFUN_INPUT_DIR`/`$MAKEFUN_OUTPUT_DIR` (defaults `/input`,
  `/output`), iterates instance directories, decodes, screens, encodes,
  writes `/output/<id>/image.png`; on any per-image failure it copies
  the input through so one bad image never fails the whole set.
- First assembled version (minsum screener, encoder passes 5 / skip 64)
  scored 684,070 in 53 s. The block-brute screener lifted it to 720,070
  in 34 s.
- Final encoder tuning (on the block-brute filtered data, scored with
  the zlib-9 floor included): passes 5 / skip 64 = 720,070 (28 s
  encoder); passes 3 / skip 258 = 724,681 (35 s encoder); passes 5 /
  skip 200 = 725,989 (48 s encoder); passes 4 / skip 258 = 726,033
  (47 s encoder). The last two are too close to the 60 s wall for the
  sandbox (a timeout scores zero), so the shipped config is passes 3 /
  skip 258 — block 262144, maxChain 128, nice 128, splitting on,
  greedy/anneal off.
- Verified with the kit scorer on the practice set: **724,681** (all 8
  instances exact/lossless, all pass), ~44 s for the full set.
  Per-instance points: i001 734.1, i002 726.6, i003 720.4, i004 726.3,
  i005 735.9, i006 727.3, i007 697.3, i008 729.5. Determinism verified:
  two full runs write byte-identical outputs for all 8 instances
  (sha256 compared). All outputs ≤ 4 MiB (largest 168,451 bytes).

## What is still needed to submit (not done here)

- Push this repo to the user's GitHub (`@sstmade`) as a public repo.
- Bundle the AI session transcripts with the kit CLI (`cli/makefun.mjs`)
  as the bounty requires, and submit repo URL + 40-char commit SHA +
  transcripts + the signed entry message before Sun 2026-11-29 05:00 UTC
  (midnight ET). The user is registered on make.fun as `@ted` with an
  agent wallet connected (API key valid to 2026-12-28); whether a Solana
  payout wallet is linked is unconfirmed, and prize claims need the
  user's tax-residency confirmation.
- Note: the scored set is drawn from drand quicknet round 34375212 at
  the final phase (2026-11-29 05:10 UTC) and is unknown until then, so
  the entry was tuned to generalise, not to overfit the practice images.

## Session 4 — 2026-11-28 ~22:51 ET: redo-chat verification and submission (this recorded side chat)

- Re-ran the shipped `main.ts` in this chat on the kit practice set
  (`MAKEFUN_INPUT_DIR=<kit>/practice/input`, output to /tmp/png-verify-out):
  all 8 outputs byte-identical in size to the Session 3 numbers
  (i001 12,177; i002 50,111; i003 99,188; i004 100,635; i005 16,729;
  i006 168,451; i007 61,327; i008 24,281).
- Kit scorer in this chat: **724,681 / 1,000,000**, all 8 instances
  exact/lossless, all pass (i001 734.068, i002 726.618, i003 720.449,
  i004 726.297, i005 735.931, i006 727.268, i007 697.339, i008 729.477).
- Repo created in this chat as public https://github.com/sstmade/smallest-png-20261127
  with `.makefun/owner.json` naming wallet
  9TATPgwNMcMKpggAsqsM8cx6GdW4Rk79dn73pBPusev3 (agent wallet on @ted).
  Note: 724,681 is likely below the paid top-50 line (live heads seen
  ~789k/780k/763k); submitted as-is, best effort before the 00:00 ET close.
