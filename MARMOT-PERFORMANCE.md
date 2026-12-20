# Browser startup costs in Few · notes for marmot-ts maintainers

**Could you check two import boundaries in the current upstream build?** In the version derived from your code, importing a small binary helper retains unrelated component codecs. Separately, a browser with no groups downloads the group engine before it has a group to open. The first finding has a small, reproducible packaging experiment. The second needs coordination with the downstream client.

## Which implementation we measured

Few at `311a61d` uses `@941design/marmot-engine@0.2.0-alpha.1`. Its README identifies [marmot-ts revision 50192e1](https://github.com/marmot-protocol/marmot-ts/commit/50192e117e986d894c16ea1f8922600dc33a0db3) as the source for core, engine and audit. The vendor port uses `ts-mls` aliased to `@941design/ts-mls@2.0.0-rc.16-941design.1` and has local changes. Few also uses `@941design/nostr-events@0.2.0-alpha.2` and `@941design/marmot@0.2.0-alpha.8` with Few's patch in `app/patches/`.

We measured this consumer stack on 20 December 2026. **We have not measured current upstream marmot-ts.** The client package, its patch, and Few's choice to initialize messaging on every route are downstream concerns. Paths below refer to the installed distributions.

## 1. Small imports retain component codecs

Each row is a separate minified browser build with one named export. Values are gzip bytes, level 9. The direct file is a diagnostic control outside the supported package API.

| Export | Public entry | Direct file | Public entry after experiment |
| --- | ---: | ---: | ---: |
| `encodeVarint` from `/core` | 9,505 | 357 | 4,153 |
| `StateNotificationLedger` from `/engine` | 9,463 | 764 | 4,270 |
| `MarmotGroupEngine` from `/engine` | 101,193 | 101,071 | 100,834 |
| `createMarmotClient` from downstream client root | 386,254 | 386,248 | 386,242 |

The `encodeVarint` public build included `core/components/encrypted-media.js` (3,205 minified bytes), `host-safety.js` (1,977 bytes) and both browser and common modules of `debug`. The core entry re-exports the components index, which re-exports the dictionary. In `dist/core/components/dictionary.js`, nine module-scope calls to `defineCodec` capture encoder and decoder functions. In this build the factory simply returns an object.

In a disposable copy we added a pure-call annotation to **only those nine calls**. The unchanged copy reproduced the original sizes. For example, the edited declaration looked like this.

```js
const ENCRYPTED_MEDIA_CODEC = /* @__PURE__ */ defineCodec(
  GROUP_ENCRYPTED_MEDIA_COMPONENT_ID,
  decodeEncryptedMediaPolicyV1,
  encodeEncryptedMediaPolicyV1
);
```

This reduced the compressed helper build by 5,352 bytes, while the full client changed by just 12 bytes. A utility-only entry point or verifiably pure codec declarations would help selective consumers. Check that the annotations survive publication and that importing a codec still initializes everything it needs. We did not test runtime behavior of this experimental edit. Avoid a package-wide side-effect declaration without auditing initialization.

### Reproduce the import experiment

Run from Few's `app/` with the locked, patched dependencies installed, Node 22.23.5 and esbuild 0.27.3. Use a disposable dependency tree for the annotation trial. The script reads installed files and writes only the selected bundle and metadata to a temporary directory.

```sh
set -eu
out=$(mktemp -d)
probe() {
  printf 'export { %s } from "%s";\n' "$1" "$2" |
    "${ESBUILD:-./node_modules/.bin/esbuild}" --bundle --platform=browser --format=esm \
      --target=es2022 --minify --legal-comments=none \
      --outfile="$out/$1-$3.js" --metafile="$out/$1-$3.json"
  printf '%s %s ' "$1" "$3"
  python3 -c 'import gzip,sys; print(len(gzip.compress(sys.stdin.buffer.read(), compresslevel=9, mtime=0)))' < "$out/$1-$3.js"
}
engine=@941design/marmot-engine
dist=./node_modules/$engine/dist
probe encodeVarint "$engine/core" public
probe encodeVarint "$dist/core/binary.js" direct
probe StateNotificationLedger "$engine/engine" public
probe StateNotificationLedger "$dist/engine/state-notifications.js" direct
probe MarmotGroupEngine "$engine/engine" public
probe MarmotGroupEngine "$dist/engine/group-engine.js" direct
probe createMarmotClient @941design/marmot public
probe createMarmotClient ./node_modules/@941design/marmot/dist/client/create-client.js direct
```

The measurements used Python gzip level 9 with a zero timestamp. Compressor versions may change counts slightly. Inspect `outputs[*].inputs[*].bytesInOutput` in the metafiles to see which modules survived. For upstream, substitute the corresponding public exports and built files from the same revision. A useful CI check would identify unrelated codecs retained by the binary-only fixture and track the full engine separately.

## 2. First visit with no groups

Few loads a shared messaging session even for the public homepage so that invitations and direct messages work in the background. In a fresh profile with an empty local relay, we measured the following after six seconds on the homepage.

| Source family | Minified code, UTF-16 units ÷ 1,024 | Covered by V8 |
| --- | ---: | ---: |
| Downstream `@941design/marmot` client package | 664.4 | 7.47% |
| Vendored `marmot-engine/dist/engine` | 120.5 | 0.43% |
| Vendored `marmot-engine/dist/core` | 76.3 | 17.52% |
| Aliased `ts-mls` | 106.9 | 17.01% |
| Within engine, `group-engine.js` alone | 64.6 | 0.24% |

The last row is a subset. Sizes are generated UTF-16 code units divided by 1,024, before compression. Coverage measures included source ranges, not CPU time or safely removable code. In particular, message handling and recovery paths must remain available when events arrive.

Few's `src/lib/marmot/client/createClient.ts` imports the client factory. The downstream `dist/client/group-runtime.js` statically imports `MarmotGroupEngine` along with several helpers. It constructs the engine inside an already asynchronous `constructEngine`. The downstream pipeline and group runtime modules alone account for approximately 99,100 and 68,000 UTF-16 units. Most of the client footprint is outside upstream's engine.

**Suggested joint experiment.** Check whether the small helpers needed during startup can be imported independently of the group engine class. In the client, try loading the implementation at first actual engine construction, preloading immediately for stored groups. Check the resulting browser dependency graph for other static paths to the class. Compare time to first usable group as well as startup cost. A direct import of the entire client factory made essentially no difference in our test.

Exercise an empty account receiving its first invitation while the chunk is pending, a returning account with existing groups, a reconnect during loading, and a failed download followed by retry. Confirm event order, persistence, account teardown and complete replay. A smaller startup bundle would be a poor trade if it delayed or lost the first message.

### Browser measurement details

- Static Next.js 14.2.35 Pages Router build with Terser, production browser source maps enabled only in a temporary copy, `NEXT_PUBLIC_RELAYS=ws://localhost:7777`, disposable strfry, public hosts unreachable. Chromium 145 on Linux arm64, 412 × 850 CSS pixels, no simulated CPU throttling.
- One fresh isolated context per path, then one repeat navigation in that context. Wait six seconds after load with no interactions. All twelve visits reached Few's local DM subscription mark. No established group history, real invitation payload or remote signer was used.
- Start Playwright JS coverage before navigation. Flatten nested V8 ranges into disjoint covered intervals. Attribute each generated span to its preceding source-map segment on that line, grouping by the final package path after nested `node_modules`. Intersect spans with covered intervals. These are approximate generated-code measurements. The original Lighthouse report cannot assign unused compressed bytes to individual packages.
- On all six paths the same engine code (about 123,400 UTF-16 units) appeared with 0.43% coverage on both visits. The table below sums Resource Timing `transferSize` for Next chunks, including response headers. It excludes HTML, images and other resources. Repeat visits used the HTTP cache and still evaluated JS.

| Direct entry | First visit, KiB | Repeat transfer, KiB |
| --- | ---: | ---: |
| `/` | 997 | 0 |
| `/info/` | 1,036 | 0 |
| `/add/` | 1,049 | 0 |
| `/contacts/` | 1,056 | 0 |
| `/groups/` | 1,070 | 0 |
| `/settings/` | 1,052 | 0 |

The unmodified Few export's mobile Lighthouse runs reported about 86% unused code in one mixed messaging chunk. That chunk also includes the downstream client and other dependencies. The source-level observations above are a better guide for assigning work. The separate wait for relay connections in Few is excluded from the proposed upstream work.
