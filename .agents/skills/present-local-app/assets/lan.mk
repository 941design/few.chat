.PHONY: lan present-vm
lan:
	@bash .agents/skills/present-local-app/scripts/lan-on-mac.sh

present-vm:
	@test -s .lan-session || { echo 'Run make lan on the Mac first.' >&2; exit 1; }
	@PRESENT_ORIGIN_FILE=.lan-session PRESENT_SESSION_FILE=.present-session PRESENT_PORT=0 node .agents/skills/present-local-app/scripts/present.cjs http://localhost/
