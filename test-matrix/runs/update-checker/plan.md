# Update-checker refactor

Remove the copied fetch flow and the duplicated pure comparison examples. Keep the same-version, mismatch, latched, and missing-baked-version inputs. Exercise both non-OK statuses through the real shared fetch helper in its existing response case.
