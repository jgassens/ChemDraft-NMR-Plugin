# Ilm-NMR-P31-derived ³¹P HOSE shift statistics: attribution and licenses

The bundled table `src/providers/ocl/ilm-nmr-p31.database.json` is derived from
**Ilm-NMR-P31 v3.0**. It was built from the GitHub repository
`clacor/Ilm-NMR-P31` at commit `ead6f914d2bdfb60e4befea72ea503d32978d358`, whose
content is identical to v3.0 on Zenodo. Three notices apply: the CC BY 4.0
attribution for Ilm-NMR-P31 v3.0, the CC BY 4.0 attribution for NMRexp, and the
BSD-3-Clause license text of the GitHub copy. The data is redistributed with the
author's permission (owner, 2026-11-20).

## CC BY 4.0 attribution

Licensed under Creative Commons Attribution 4.0 International (CC BY 4.0):
https://creativecommons.org/licenses/by/4.0/

- **Ilm-NMR-P31 v3.0.** Ilm-NMR-P31 v3.0, Zenodo (repository clacor/Ilm-NMR-P31, copyright (c) 2026 Robert Geitner), published
  2026-06-19, DOI 10.5281/zenodo.20762603 (record 20762603; series record 8260782),
  43,317 entries, CC BY 4.0. Original publication: Hack et al. (2023),
  DOI 10.1186/s13321-023-00792-y.
- **NMRexp.** Wang, Jun-Jie and Zhu, Rong, NMRexp, Zenodo,
  DOI 10.5281/zenodo.17296666, CC BY 4.0. Paper: Wang, J.-J., Jin, Y., Zhi, C.-Y.
  et al., Scientific Data 12, 1954 (2025), DOI 10.1038/s41597-025-06245-5. About
  27,000 of the 43,317 entries in Ilm-NMR-P31 v3.0 come from NMRexp.

**Change notice.** Changes were made. The original records were filtered
(environments with fewer than five observations were dropped) and transformed into
aggregated HOSE environment shift statistics. The table holds no structures and no
original records. It is not endorsed by the dataset authors.

The same records are also the main source of the ³¹P typical shift values in
`src/providers/typical/typical-shifts.json`: their assigned shifts were summarized per kind of
phosphorus atom into counts, medians and percentiles (summary values only, under the key
`ilm-nmr-p31`, CC BY 4.0). See `src/providers/typical/TYPICAL_SHIFTS_LICENSE.md`.

## BSD-3-Clause (GitHub copy of Ilm-NMR-P31)

BSD 3-Clause License

Copyright (c) 2026, Robert Geitner

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright notice, this
   list of conditions and the following disclaimer.

2. Redistributions in binary form must reproduce the above copyright notice,
   this list of conditions and the following disclaimer in the documentation
   and/or other materials provided with the distribution.

3. Neither the name of the copyright holder nor the names of its
   contributors may be used to endorse or promote products derived from
   this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
