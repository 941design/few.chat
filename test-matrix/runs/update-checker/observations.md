# Update-checker inventory

Nine tests copied the fetch and guard logic into their own bodies. They either never invoked application code or invoked only the pure comparison helper that already had direct tests. The shared fetch helper has direct request, response, timeout, and cancellation tests. The hook's timer and browser-event wiring are outside the Vitest attribution shown here.
