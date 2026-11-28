# Avatar selection

Replaced random membership sampling with a deterministic test that reaches every manifest image. It catches a selector stuck on a valid image, which passed the old test regardless of sample size.

The case count stayed at 60. The four original kills were preserved and two additional mutants were killed. All six generated mutants were killed after the edit. The scoped Vitest run passed all 60 cases.
