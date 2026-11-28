.PHONY: present
PRESENT_HOST_PORT ?= auto
present:
	@bash .agents/skills/present-local-app/scripts/open-on-mac.sh --session .present-session "$(PRESENT_HOST_PORT)"
