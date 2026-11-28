# Text and invitation routing

Removed the standalone embedded HTTP example after confirming that the multiple-link case checks the same text boundaries and HTTP output. The trailing-period, punctuation-run, and closing-parenthesis input cases now share one table and keep exact token assertions. Invitation URL and banner cases stayed in place because they exercise distinct output paths and state precedence.

The scoped matrix went from 24 to 23 cases and preserved all 68 original kills out of 71 generated mutants. Requirement anchors were preserved with zero waivers. A post-change rerun passed all 39 cases from the three selected unit files.
