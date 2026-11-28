# DM construction pilot inventory

Scope is the public output of buildChatRumor and feedbackMarkerTags in directMessages.ts, limited to tag ordering and presence, timestamp units, serialized content and optional build-version metadata. The matrix covers four Vitest files with direct calls, using JUnit case attribution. Other cases in these files serve as controls and can protect behaviours outside this scope.

| Unit | Tier | Origin | Evidence from source |
| --- | --- | --- | --- |
| buildChatRumor | contract | c345fad, feedback feature | Pins ordinary and extra tags, equivalent empty and omitted tags, ID length and dependence on tags, optional build version, and feedback markers reaching the inner rumor. AC-MARKER-1. |
| mutation-gaps | contract | c345fad, feedback feature | Repeats ordering, omitted/empty tags, and build-version cases. Adds coverage for epoch seconds, message kind, and empty build version. Unrelated blocks cover payload parsing, encryption, and media. AC-MARKER-1. |
| mutation-gaps-2 | contract | c5ee5c7, mutation follow-up | Checks the actual text and image envelope emitted at the constructor, including thumb-only images. Unrelated blocks cover other DM contracts. |
| dmPublishTimeout | contract | 29ff1ad, late relay acknowledgement regression | Constructs a rumor as setup and observes an acknowledgement through a simulated relay. Its regression target is transport timing. |

The archived Stryker report targets Marmot and storage, so the pilot uses nine hand-written perturbations. One is a control that appends an empty array and should leave observable output unchanged. This is a bounded sample, so zero kills for a case do not establish that it lacks value.

The feedback epic's historical AC-MARKER-1 names the old client value, `nostling`; rebrand commit d7b3040 intentionally changed the live marker to `few`. Preserve the current value when consolidating. AC-MARKER-3 maps in part to the dedicated ordinary-rumor case. AC-MARKER-2 concerns the actual sealed/outer boundary and is outside this constructor matrix. The feedback E2E file exercises settings navigation and maintainer replies.
