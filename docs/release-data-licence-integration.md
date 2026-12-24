# Data license integration

Root `package.json` declares five data assets under `dataLicenses`.
The NMRShiftDB2-derived ¹H/¹³C shift statistics and the NMRShiftDB2-derived GNN
model weights (with their training-domain counts) use the **nmrshiftdb2 Database
License (ODbL-derived)**. The Ilm-NMR-P31-derived ³¹P shift statistics use
**CC BY 4.0** (Ilm-NMR-P31 v3.0, doi:10.5281/zenodo.20762603, which includes NMRexp
data, doi:10.5281/zenodo.17296666, also CC BY 4.0); both credits are required. The
GitHub copy the table was built from carries its own BSD-3-Clause license, copyright
(c) 2026 Robert Geitner, whose credit is kept. The NMRexp-derived ¹⁹F model weights,
training-domain counts and HOSE table (`src/providers/gnn/model-19F/`) also use
**CC BY 4.0**; their entry is `F19_DATA_LICENSE_ENTRY` in
`src/providers/gnn/modelRelease.ts`, and the test requires `package.json` to carry it
verbatim. The typical shift values (`src/providers/typical/typical-shifts.json`,
summary values only; [method](typical-shifts.md)) come from three sources whose values
stay under their own keys and licenses: NMRexp (**CC BY 4.0**, the ¹⁹F main source; this
makes NMRexp a direct source of typical values, separate from the ¹⁹F model entry),
Ilm-NMR-P31 v3.0 (**CC BY 4.0**, the ³¹P main source) and NMRShiftDB2 (**nmrshiftdb2
Database License**, ¹H/¹³C and the second ¹⁹F/³¹P source). Their entry is
`TYPICAL_SHIFTS_DATA_LICENSE_ENTRY` in `src/providers/typical/dataLicense.ts`; the
NMRShiftDB2 entry's `attribution` and the Ilm-NMR-P31 entry's `note` end with the
sentences `NMRSHIFTDB2_TYPICAL_SHIFTS_ADDITION` and `ILM_TYPICAL_SHIFTS_ADDITION` from the
same file. The test requires `package.json` to carry all three verbatim. Nothing uses the
table yet, so the built package does not contain it; the declaration and its notice ship.
The plugin code uses MIT.
[NMRShiftDB2 notice](../src/providers/ocl/NMRSHIFTDB2_LICENSE.md) · [Ilm-NMR-P31 license](../src/providers/ocl/ILM_NMR_P31_LICENSE.md) · [NMRexp ¹⁹F notice](../src/providers/gnn/model-19F/NMREXP_LICENSE.md) · [Typical shift values notice](../src/providers/typical/TYPICAL_SHIFTS_LICENSE.md)

The host's `tools/plugin-extract/gates.ts` reads `package.json` and validates
`dataLicenses`: each dataset requires non-empty `name` and `license` fields,
and each declared `noticeFile` must exist. The optional `path` records the source
artifact the declaration covers. The explicit declarations cover JSON artifacts
outside the data directories detected by the host's `findBundledDataPaths` heuristic.

Every entry also carries two optional display fields: `attribution`, the exact credit
line a user should see (authors, title, year, license), and `url`, one https link to the
dataset's DOI or homepage. `src/tests/dataLicense.test.ts` requires both on every entry.
The packager copies `package.json` unchanged, so the fields ship in the ZIP.

The vendored SDK's strict `PluginManifest` schema governs `src/manifest.ts`.
The data license declarations live in the package metadata.

## Installable package

`npm run package` invokes `scripts/package.ts`, which calls the existing standalone
bundler and then `scripts/package-notices.ts`. The latter uses `dataLicenses` as
the notice inclusion configuration: it copies every declared `noticeFile` at its
original relative path, root `package.json`, and `THIRD_PARTY_NOTICES.md` into the
staged package. It recreates the ZIP and SHA-256 sidecar after those additions.
Missing notices fail packaging and remove the ZIP and sidecar.

Vite compiles both databases and the GNN training-domain counts into the
predictor's JavaScript chunks, and emits the GNN model files (`1H.fp16-*.onnx`,
`13C.fp16-*.onnx`, `19F.fp16-*.onnx`) as package files. The ¹⁹F table and training
domain are a separate chunk, loaded only for a ¹⁹F prediction. Each `path` identifies
the source artifact; the model entries list their `files`. Every notice file keeps its
source path in the ZIP.

## Verification

`src/tests/manifest.test.ts` validates and registers the runtime manifest with the
vendored SDK/host. `src/tests/dataLicense.test.ts` verifies the package declaration,
dataset paths, notice contents, ZIP inclusion, updated checksum, and missing-notice
failure. The package integration test runs both the ¹³C and ³¹P commands against
the built predictor, so it verifies the bundled tables can be used from the ZIP.

Release artifact tests require a clean committed checkout and a current package:

```sh
npm run package
CHEMDRAFT_REQUIRE_PACKAGE_TESTS=1 npx vitest run src/tests/dataLicense.test.ts
CHEMDRAFT_REQUIRE_PACKAGE_TESTS=1 npx vitest run src/tests/packageAssetReferences.test.ts
CHEMDRAFT_REQUIRE_PACKAGE_TESTS=1 npx vitest run src/tests/packageIntegration.test.ts
```
