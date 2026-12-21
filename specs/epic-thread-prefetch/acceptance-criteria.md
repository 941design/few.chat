**AC-HIST-1** — Group and contact lists start bounded background reads of stored messages before selection without marking threads read.
**AC-HIST-2** — Opening uses completed or pending reads, discards invalidated data and falls back after failure. DM repair stays on open.
**AC-HIST-3** — Contact lists start relay history before selection and share inbox traffic across peers. Failed requests remain retryable and local messages do not wait for relays.
