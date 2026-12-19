// The static homepage is exported in the default theme and in English. A
// visitor whose saved theme or language differs would see that version for a
// moment before the app applies their settings. A small script in the document
// head marks such visits, the page stays hidden while marked, and the app
// removes the mark once the saved settings are applied. Everyone else keeps the
// immediate first paint.

export const PENDING_PAINT_ATTRIBUTE = 'data-few-pending';

// Reveal the page anyway if the application bundle never arrives.
export const PENDING_PAINT_TIMEOUT_MS = 4000;

export const pendingPaintCss = `html[${PENDING_PAINT_ATTRIBUTE}] body{visibility:hidden}`;

// Mirrors readSettings (theme, with the legacy `mood` key) and the language
// resolution in LanguageProvider (stored choice, else browser language, where
// an undetectable language means German). An unknown stored theme hides the
// page although the app will fall back to the default: harmless.
export function pendingPaintScript(settingsKey: string, defaultTheme: string): string {
  return `(function(){try{` +
    `var s=JSON.parse(localStorage.getItem(${JSON.stringify(settingsKey)})||'null')||{};` +
    `var t=s.theme||s.mood;` +
    `var n=navigator.language;` +
    `var l=s.language||(!n||n.toLowerCase().indexOf('de')===0?'de':'en');` +
    `if((t&&t!==${JSON.stringify(defaultTheme)})||l!=='en'){` +
    `var d=document.documentElement;d.setAttribute('${PENDING_PAINT_ATTRIBUTE}','');` +
    `setTimeout(function(){d.removeAttribute('${PENDING_PAINT_ATTRIBUTE}')},${PENDING_PAINT_TIMEOUT_MS});` +
    `}}catch(e){}})()`;
}

export function revealPage(): void {
  document.documentElement.removeAttribute(PENDING_PAINT_ATTRIBUTE);
}
