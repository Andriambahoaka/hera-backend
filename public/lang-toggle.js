// FR/EN toggle shared by the public pages (privacy policy, account deletion).
// External file: helmet's CSP blocks inline scripts. Each <section> carries
// its page title in data-title.
const fr = document.getElementById('fr');
const en = document.getElementById('en');
const frBtn = document.getElementById('frBtn');
const enBtn = document.getElementById('enBtn');
const footerLang = document.getElementById('footerLang');
function setLang(lang) {
  const isFr = lang === 'fr';
  fr.hidden = !isFr;
  en.hidden = isFr;
  frBtn.setAttribute('aria-pressed', String(isFr));
  enBtn.setAttribute('aria-pressed', String(!isFr));
  footerLang.textContent = isFr ? 'Version française' : 'English version';
  document.documentElement.lang = lang;
  document.title = (isFr ? fr : en).dataset.title;
}
frBtn.addEventListener('click', () => setLang('fr'));
enBtn.addEventListener('click', () => setLang('en'));
