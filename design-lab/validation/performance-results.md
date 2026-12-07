# Prototype performance

In one run of the standalone sample in the installed Astra 0.2.770 engine, synchronous event dispatch and DOM insertion for the State explorer's 100-tab fixture took 9 ms. The 500-tab fixture took 33 ms. Counts were checked against mounted rows. The 358 × 674 CSS px viewport had no horizontal document overflow with the sidebar collapsed.

This measures the sample action from entry to synchronous return. It excludes Gecko page loading, rendering to the display, engine-backed tabs, profiling overhead in real use, long-session memory, GPU or battery effects, and cross-machine variance. The sample currently mounts all 500 tab rows. Test scrolling, focus and frame responsiveness under live tab churn before deciding whether to reuse the production virtual window and where its boundary should be.

[Raw results](results.json) · [Validation command](../README.md#launch-the-prototype)
