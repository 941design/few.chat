---
name: present-local-app
description: Present a VM-local web app in a read-only Mac viewer, stream it through a Lima SSH tunnel and operate the same page inside the VM with Playwright.
---

# Present a local app

For interactive access from a physical device or scannable invitations, follow [Optional LAN access](references/lan-access.md) before launching the presented browsers.

1. Read the project's startup instructions and package scripts. Identify its working directory, dependencies, app URL and any required backend. Reuse a healthy local server or run its documented development command on a free loopback port. Check the HTTP response and later the rendered page.
2. Set `skill` to this skill's absolute directory. Run the presenter from the project working directory. It resolves the Node package `playwright` from the project or skill. If absent, install it in a temporary tools directory and run the presenter from there. Use the matching package's `npx playwright install chromium` when the matching browser is missing. Check `PLAYWRIGHT_BROWSERS_PATH` if the image contains several browser caches. Headless Chromium needs its Linux shared libraries and works without DISPLAY.
3. Set `project_root` to the shared checkout. Add `.present-session` and `.present-session.*` to its Git ignore rules before launch. The presenter writes the current viewer address and Lima instance there. Set `PRESENT_INSTANCE` if the guest hostname without its `lima-` prefix differs from the instance name. Run the command below in a long-lived process session. The VM assigns an available ephemeral viewer port at launch. Set `PRESENT_PORT` to request a specific guest port. For retained browser storage set `PRESENT_PROFILE` to a dedicated absolute directory owned by the VM user, used by just one presenter at a time. By default each launch gets an empty temporary profile. Reloading the viewer keeps the current page. Cookies and local storage in a retained profile follow Chromium persistence semantics.

   ```sh
   PRESENT_SESSION_FILE="$project_root/.present-session" node "$skill/scripts/present.cjs" "$app_url"
   ```

4. Provide a Mac-side `make present` target. Inspect the project Makefile and reuse an existing equivalent target. If missing, append the recipe from [assets/present.mk](assets/present.mk) to the Makefile (create it if needed), adjusting the skill path to its installed location. Preserve the existing default goal and add the target to any help listing. Give the user `make present` from the shared checkout on their Mac. Each tunnel selects an available ephemeral port on the Mac. Set `PRESENT_HOST_PORT` to a port number if you need a specific address. Each presenter launch refreshes the session file. Ctrl-C in the Mac terminal closes its tunnel. Keep the printed Unix socket path for VM-side control.

5. Send trusted JavaScript on stdin to the local control helper. Each invocation receives the same Playwright Page. Use its locators, mouse, keyboard and navigation methods. Inspect headings or an accessibility snapshot before acting. Keep journeys in this tab. The viewer follows the presented page, including viewport changes and pointer markers. Its fit and actual-size controls affect display scale only.

   ```sh
   python3 "$skill/scripts/control.py" "$socket" <<'JS'
   return await page.locator('body').ariaSnapshot();
   JS
   python3 "$skill/scripts/control.py" "$socket" <<'JS'
   await page.setViewportSize({width:390,height:844});
   return page.viewportSize();
   JS
   ```

6. Verify a frame request returns an image, compare its dimensions with `page.viewportSize()`, and inspect the rendered app through the control socket. A working app URL with a failing viewer suggests checking the presenter process, token path and host forwarding. A working viewer showing an app error calls for checking the dev server and app dependencies. Control is a private Unix socket that executes code as the launching VM user. The viewer uses a bearer URL and a VM-only browser profile. Keep host personal profiles out of the launch configuration.
7. Stop the printed presenter PID with SIGTERM for profile cleanup, then stop the dev server if started for the presentation. Stop any dedicated host tunnel. Console audio forwarding has its own lifecycle.

For two independent browser sessions, pass a second app URL after the first (the same origin is fine). The viewer starts in split screen and its selector can show either session alone. In control commands use `pages[0]` and `pages[1]`. Each has separate browser storage. The second profile is temporary.

For mobile comparisons, add `--multi-device` before the URL. This starts four isolated Chromium sessions. The viewer offers **Three mobiles**, **Desktop + mobile**, and individual views. Switching layouts keeps the sessions alive. The desktop uses a 1280 × 800 viewport. The phones use Playwright’s Pixel 7 device preset with mobile layout, touch, and a mobile user agent. Use `pages[0]` for desktop and `pages[1]` through `pages[3]` for the phones. The mixed view pairs desktop with Mobile 1. Optionally pass up to four URLs in that order; omitted sessions open the first URL.

Change the layout for connected viewers by sending `return setLayout("0,1");` through the control socket. Use `"1,2,3"` for three phones, `"0,1"` for the mixed or two-browser split, or a single zero-based index as a string to focus one session. A viewer can still select a local view until the next presenter command.
