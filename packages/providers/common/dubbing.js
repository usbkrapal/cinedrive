// SPDX-License-Identifier: MIT
'use strict';
// Which dubbing a release has, read from its title and from provider fields (docs/SELECTION.md §5). Only what is
// written there counts: no marks = unknown ({langs: [], kinds: [], original: false}), never a guess from the script
// of the title. Conventions of titles, written from observation; clean-room, no tables copied.
//   langs     two-letter codes of the sound (lang_codes.js), Russian first
//   kinds     of the translation, best first: dub, license, mvo (several voices), dvo (two), avo (author's), vo (one)
//   original  the original sound is there (named as such)
//   studio    a voice studio named in the title or by the provider ('' none)
// Subtitles are cut out first: «Original + Sub (Rus)» has no Russian sound. Language words count only behind the film's
// name (after the year, season, resolution or rip name), never in an episode's name («S01E02.The.Russian.Job»), or as a
// bracket of their own («[RUS(int), JAP+Sub]»).
// A number of tracks may stand before a language: «2xRus».
// A bare «Dub» / «MVO» / «закадровый» says no language: it is Russian in a title written in Russian (Ukrainian in a
// Ukrainian one), otherwise only when a language stands beside it. «English Dub» is English in any title.
// Beside a Ukrainian track each track counts for itself: «Dub + MVO (Ukr)» in a Russian title is a Russian dub (bareItems).
const { langCode } = require('./lang_codes');

const W = 'A-Za-z0-9\\u0400-\\u04FF', L = '(?:^|[^' + W + '])', R = '(?![' + W + '])';
const word = (body, flags) => new RegExp(L + '(?:' + body + ')' + R, flags === undefined ? 'i' : flags);

const COUNT = '(?:\\d{1,2}\\s?[xх]\\s?)?';
const KINDS = ['dub', 'license', 'mvo', 'dvo', 'avo', 'vo'];
const KIND_WORDS = {
    dub: word('\\d?[xх]?\\s?(?:dub(?:bed|bing)?|дубл|дубляж|дублирован[а-яё]*|дубльован[а-яіїє]*)'),
    license: word('лиценз[а-яё]*|ліценз[а-яіїє]*|licen[sc]ed?'),
    mvo: word('\\d?[xх]?\\s?(?:[pl]?mvo|(?:профессиональн[а-яё]*\\s+|любительск[а-яё]*\\s+|проф\\.?\\s*)?(?:многоголос[а-яё]*|багатоголос[а-яіїє]*))'),
    dvo: word('\\d?[xх]?\\s?(?:[pl]?dvo|двухголос[а-яё]*|двоголос[а-яіїє]*)'),
    avo: word('\\d?[xх]?\\s?(?:avo|авторск(?:ий|ая|ое)(?:\\s+(?:одноголосый\\s+)?(?:перевод|озвучка|закадровый))?)'),
    vo: word('\\d?[xх]?\\s?(?:[pl]?vo|одноголос[а-яіїєё]*)')
};
// Short codes mean something only as a whole segment: «/ ДБ, ПМ, СТ /» (two letters), «| D, P» (one, with a number).
const CODES = {
    '/': { 'дб': 'dub', 'пм': 'mvo', 'лм': 'mvo', 'пд': 'dvo', 'лд': 'dvo', 'по': 'vo', 'ло': 'vo', 'ап': 'avo', 'ру': 'ru', 'ст': '' },
    '|': { d: 'dub', 'д': 'dub', p: 'mvo', 'п': 'mvo', p1: 'vo', 'п1': 'vo', p2: 'dvo', 'п2': 'dvo', l: 'mvo', 'л': 'mvo', l1: 'vo', 'л1': 'vo', l2: 'dvo', 'л2': 'dvo', a: 'avo', 'а': 'avo' }
};
// Voice studios that dub into Russian. The language is certain, the kind of translation is not.
const STUDIOS = ['LostFilm', 'NewStudio', 'AniLibria', 'AniDUB', 'HDRezka Studio', 'HDRezka', 'TVShows', 'Jaskier', 'AlexFilm', 'BaibaKo', 'ColdFilm', 'IdeaFilm', 'Кубик в Кубе', 'Кураж-Бамбей', 'Red Head Sound', 'RHS', 'Невафильм', 'SDI Media', 'Novamedia', 'Amedia', 'Амедиа',
    'RuDub', 'LE-Production', 'NovaFilm', 'ViruseProject', 'Gears Media', 'FocusStudio', 'AniStar', 'AnimeVost', 'SHIZA Project', 'Studio Band', 'JAM Club', 'Flarrow Films', 'Omskbird', 'Byako Records'];
// ... and those that are words as well: only as an item of their own («| Goblin», «AVO (Goblin)»)
const WORD_STUDIOS = ['Goblin', 'Гоблин', 'Пифагор', 'DreamCast', 'SoftBox'];
const spaced = s => s.replace(/[-\s]/g, '[-\\s._]?');
const STUDIO_RES = STUDIOS.map(s => word(spaced(s))).concat(WORD_STUDIOS.map(s => new RegExp('(?:^|[|;,+([])\\s*' + s + '\\s*(?=$|[|;,+)\\]])', 'i')));
const ALL_STUDIOS = STUDIOS.concat(WORD_STUDIOS);

// Languages as whole words behind the film's name. The three-letter ones that are no words in any case.
const ANY_CASE = 'rus|russian|ukr|ukrainian|eng|english|german|french|truefrench|italian|spanish|latino|castellano|portuguese|dublado|polish|turkish|japanese|korean|chinese|hindi|kazakh|georgian|czech';
const UPPER = 'GER|FRE|FRA|ITA|iTA|SPA|POR|POL|TUR|JPN|JAP|KOR|CHI|HIN|KAZ|GEO|CZE|BEL';
const ALIAS = { truefrench: 'fr', latino: 'es', castellano: 'es', dublado: 'pt' };
const RU_WORDS = /русск(?:ая|ий|ое)\s+(?:озвучк|дубл|перевод|дорожк|язык|звук)|(?:на|язык:?)\s+русск|рус\.\s?(?:озв|дуб|звук)|(?:озвучка|перевод|звук|аудио|дорожка|язык):?\s*рус(?:ск[а-я]*)?(?![а-яё])/i;
const UK_WORDS = word('укр(?:аїнськ[а-яіїє]*|аинск[а-яё]*)?|дубльован[а-яіїє]*|багатоголос[а-яіїє]*|двоголос[а-яіїє]*|ліценз[а-яіїє]*');
const UK_WRITTEN = word('дубльован[а-яіїє]*|багатоголос[а-яіїє]*|двоголос[а-яіїє]*|ліценз[а-яіїє]*');
const VOICE_OVER = word('закадров[а-яё]*');
// «English Dub», «Dub (Eng)»: the dubbing is in that language, whatever the title is written in
const FOREIGN = '(?:' + ANY_CASE.split('|').filter(x => !/^(?:rus|russian|ukr|ukrainian)$/.test(x)).join('|') + '|jap|jpn|ger|ita|spa)', DUB_WORD = 'dub(?:bed|bing)?', NO_RUS = '(?!\\s*[,/+&]\\s*(?:rus|ru|ukr|ua)(?![a-z]))';
const FOREIGN_DUB = new RegExp(L + '(?:' + FOREIGN + '[\\s._-]*' + DUB_WORD + '|' + DUB_WORD + '[\\s._-]*(?:\\(\\s*' + FOREIGN + '\\s*\\)|\\[\\s*' + FOREIGN + '\\s*\\]|[\\s._-]' + FOREIGN + R + NO_RUS + '))' + R, 'gi');
const ORIGINAL = word('original|оригинал(?:ьн(?:ая|ый)\\s+(?:дорожка|звук|язык))?|оригінал|без\\s+перевода');
// [RU], RU/EN, RU+UA: two letters only inside such a list
const PAIR = /(?:^|[[(\s,+/|])((?:RU|UA|EN)(?:\s?[,+/|]\s?(?:RU|UA|EN))+)(?=$|[\])\s,+/|])|[[(](RU|UA|EN)[\])]/g;

// a whole bracket of languages, also before the year: «[RUS(int), JAP+Sub]»
const GROUP_LANG = /^([a-z]{3,10})(?:\s*\((?:int|ext)[^)]*\)|\s+(?:int|ext))?$/i, GROUP_SUB = /^(?:hard)?subs?(?![a-z])/i;
function groupLangs(title) {
    const out = [];
    (title.match(/\[[^[\]]{3,60}\]/g) || []).forEach(g => {
        const found = [];
        let subs = false;
        const ok = g.slice(1, -1).split(/[,+/&]/).every(x => {
            const s = x.trim().replace(/^\d{1,2}\s?[xх]\s?(?=[a-z])/i, ''), m = GROUP_LANG.exec(s);
            if (GROUP_SUB.test(s)) return (subs = true);
            const c = m && new RegExp('^(?:' + ANY_CASE + '|' + UPPER + ')$', 'i').test(m[1]) ? ALIAS[m[1].toLowerCase()] || langCode(m[1]) : null;
            if (c && (!subs || m[1] !== s)) found.push(c);        // behind «Sub» it names the subtitles, unless «(int)» follows
            return !!c;
        });
        if (ok) out.push.apply(out, found);
    });
    return out;
}

const SUB_LANG = COUNT + '(?:на\\s+)?(?:rus(?:sian)?|eng(?:lish)?|ukr(?:ainian)?|ru|en|ua|рус[а-яё]*|англ[а-яё]*|укр[а-яіїє]*|forced|full|multi)(?![a-zа-яёіїє])';
const BEFORE_SUB = COUNT + '(?:russian|english|ukrainian|rus|eng|ukr|ru|en|ua|multi|русск[а-яё]*|рус|английск[а-яё]*|українськ[а-яіїє]*)';
const SUBS = [
    new RegExp(L + '(?:hard)?(?:sub(?:s|bed|title[sd]?)?|субтитр[а-яё]*|сабы?|субтитри)(?![a-zа-яёіїє])(?:[\\s.:_-]*(?:\\([^)]*\\)|\\[[^\\]]*\\]|' + SUB_LANG + '(?:[\\s.,+/&-]+' + SUB_LANG + ')*))?', 'gi'),
    // «Rus, Eng Sub», «RUS.ENG.Subs»: the whole list before the word
    new RegExp(L + '(?:' + BEFORE_SUB + '[\\s.,/&_-]+)*' + BEFORE_SUB + '[\\s._-]*$', 'i')
];
/** The title without its subtitle parts: «Sub (Rus, Eng)», «Sub Rus», «Rus.Subs», «русские субтитры». */
function withoutSubs(s) {
    let out = '', last = 0, m;
    SUBS[0].lastIndex = 0;
    while ((m = SUBS[0].exec(s))) {
        if (SUBS[0].lastIndex === m.index) { SUBS[0].lastIndex++; continue; }
        let before = s.slice(last, m.index);
        // «Rus.Subs»: the language before the word belongs to it, unless a list of its own follows or «+» parts them
        if (!/^[+,/|]/.test(m[0]) && !/[([]|rus|eng|ukr|рус|англ|укр/i.test(m[0].replace(/^[^a-zа-яё]*[a-zа-яё]+/i, ''))) before = before.replace(SUBS[1], ' ');
        out += before + ' ; ';
        last = SUBS[0].lastIndex;
    }
    return out + s.slice(last);
}
// An episode's name between SxxEyy and the technical part: its words say nothing about the sound. What stays is tags: a
// run of them at the end («The.Pilot.GERMAN.DL.1080p»), or nothing but tags («S01E02.RUS.720p»).
const EPISODE = /([^A-Za-z0-9]S\d{1,2}[\s.]?E\d{1,3}(?:[\s.]?-[\s.]?E?\d{1,3})?(?![0-9]))([^|[(/]*)/i;
const TECH = [/[^0-9A-Za-z](?:(?:19|20)\d{2}(?![0-9])|(?:2160|1080|720|480)[pрi]|WEB-?(?:DL|Rip)|(?:BD|HD|DVD)-?Rip|Blu-?Ray|HDTV|[xh]\.?26[45]|AAC)/i, /[^0-9A-Za-z]WEB(?![A-Za-z])/];
const ONE_WORD = STUDIOS.filter(s => /^[A-Za-z]+$/.test(s)).join('|');
const TAG = new RegExp('^' + COUNT + '(?:' + ANY_CASE + '|' + UPPER + '|original|[pl]?(?:mvo|dvo|avo)|vo|dub|dubbed|multi|dual|dl|proper|repack|sub|subs|subbed|\\d?x|' + ONE_WORD + ')$', 'i');
const SURE_TAG = new RegExp('^(?:\\d{1,2}[xх](?:[Rr][Uu][Ss]|[Ee][Nn][Gg]|[Uu][Kk][Rr])|[Rr]us|[Ee]ng|[Uu]kr|MULTi|iTA|' + ONE_WORD + ')$');
function withoutEpisodeName(s) {
    return s.replace(EPISODE, (all, ep, rest) => {
        const at = TECH.map(re => rest.search(re)).filter(i => i >= 0), end = at.length ? Math.min.apply(null, at) : rest.length;
        const name = rest.slice(0, end), words = name.split(/[\s._,+-]+/).filter(Boolean);
        if (/[\u0400-\u04FF]/.test(name) || words.every(w => TAG.test(w))) return all;
        let i = words.length;
        while (i > 0 && TAG.test(words[i - 1]) && (words[i - 1] === words[i - 1].toUpperCase() || SURE_TAG.test(words[i - 1]))) i--;
        return ep + ' ' + words.slice(i).join(' ') + ' ' + rest.slice(end);
    });
}
const NAME_END = [/[^0-9A-Za-zЀ-ӿ](?:19|20)\d{2}(?![0-9])/, /[^A-Za-z0-9]S\d{1,2}(?:\s?E\d{1,3})?(?![0-9A-Za-z])/i, /[^0-9](?:2160|1080|720|480)[pрi]/i, /[^A-Za-z](?:WEB-?DL|WEB-?Rip|BD-?Rip|HD-?Rip|DVD-?Rip|Blu-?Ray|HDTV)/i];
/** What follows the film's name, '' when nothing says where it ends. */
function tailOf(s) {
    const at = NAME_END.map(re => s.search(re)).filter(i => i > 0);
    return at.length ? s.slice(Math.min.apply(null, at)) : '';
}

/** The languages named in a piece of a title. */
function langsIn(s) {
    const re = new RegExp(L + COUNT + '(?:(' + ANY_CASE + ')|(' + UPPER + '))' + R, 'gi'), out = [];
    let m;
    while ((m = re.exec(s))) {
        re.lastIndex = m.index + Math.max(1, m[0].length - 1);
        if (m[2] && !new RegExp('^(?:' + UPPER + ')$').test(m[2])) continue;
        const w = (m[1] || m[2]).toLowerCase(), c = ALIAS[w] || langCode(w);
        if (c) out.push(c);
    }
    PAIR.lastIndex = 0;
    while ((m = PAIR.exec(s))) (m[1] || m[2]).split(/[^A-Z]+/).forEach(x => { const c = langCode(x); if (c) out.push(c); });
    if (UK_WORDS.test(s)) out.push('uk');
    return out;
}
/** Split at these characters, not inside brackets. */
function split(s, at) {
    const out = [''];
    let depth = 0;
    for (let i = 0; i < s.length; i++) {
        const c = s[i];
        if (c === '(' || c === '[') depth++; else if (c === ')' || c === ']') depth = Math.max(0, depth - 1);
        if (!depth && at.indexOf(c) >= 0) out.push(''); else out[out.length - 1] += c;
    }
    return out;
}
const kindsIn = s => KINDS.filter(k => KIND_WORDS[k].test(s));
/**
 * Tracks without a language of their own beside a Ukrainian one: «Dub (Studio) + Dub (Ukr)». «+» always parts two tracks;
 * a comma only when the Ukrainian one names its kind too («Dub, MVO (Ukr)», not «Dub, Ukr»).
 * @param {boolean} russian the title is written in Russian: a bare kind counts; else only a studio does
 */
function bareItems(s, russian) {
    const bare = list => list.filter(x => ((russian && kindsIn(x).length) || STUDIO_RES.some(r => r.test(x))) && !langsIn(x).length);
    const found = bare(split(s, '+'));
    if (found.length) return found;
    const items = split(s, '+,');
    return items.every(x => langsIn(x).indexOf('uk') < 0 || kindsIn(x).length) ? bare(items) : [];
}

/**
 * @param {{title: string, languages?: string[], voices?: string[], categories?: string[]}} f categories: their names
 * @returns {{langs: string[], kinds: string[], original: boolean, studio: string}}
 */
function detectDubbing(f) {
    const title = String(f.title || '').slice(0, 1024), langs = {}, kinds = {};
    let original = false, studio = '', ukrainian = /[іїєґ]/i.test(title) && !/[ыэъё]/i.test(title);       // a Ukrainian title or section
    const text = withoutSubs(withoutEpisodeName(title.replace(/nat(?:ional)?[\s._-]*geo(?:graphic)?(?![a-z])/gi, ' '))), tail = tailOf(text), voices = (f.voices || []).map(String), all = [tail].concat(voices.map(withoutSubs)).join(' ; ');

    (f.languages || []).forEach(l => { const c = langCode(l); if (c) langs[c] = true; });
    groupLangs(title).forEach(c => { langs[c] = true; });
    // codes as a whole segment between | or /, the Russian trackers' short forms: «2 x ДБ, АП (Имя), СТ»
    let coded = false;
    if (/[\u0400-\u04FF]/.test(title)) ['/', '|'].forEach(sep => text.split(sep === '/' ? /[|/]/ : '|').slice(1).forEach(seg => {
        const table = CODES[sep], codes = [];
        let first = null, other = 0;
        seg.replace(/\([^()]*\)|\[[^[\]]*\]/g, ' ').toLowerCase().split(/[,+;]/).map(x => x.trim()).filter(Boolean).forEach(part => {
            const words = part.split(/\s+/).join(' ').replace(/(^|\s)\d{1,2}\s?[xх]\s?(?=[a-zа-я])/g, '$1').split(' ');
            const known = words.every(x => Object.prototype.hasOwnProperty.call(table, x));
            if (first === null) first = known;
            if (known) codes.push.apply(codes, words); else if (!KINDS.some(k => KIND_WORDS[k].test(part)) && !STUDIO_RES.some(r => r.test(part))) other++;
        });
        // an unknown name in the list («D, P, Примеров») does not spoil it, as long as codes are the most of it
        if (!codes.length || (other && (!first || codes.length <= other))) return;
        codes.forEach(x => { if (table[x] === 'ru') { langs.ru = true; original = original || codes.length === 1; } else if (table[x]) { kinds[table[x]] = true; coded = true; } });
    }));
    // a foreign dub keeps its kind to itself when the title also has a Russian (Ukrainian) translation
    const own = all.replace(FOREIGN_DUB, ' ; '), foreign = {};
    KINDS.forEach(k => { if (KIND_WORDS[k].test(own)) kinds[k] = true; else if (KIND_WORDS[k].test(all)) foreign[k] = true; });

    langsIn(all).forEach(c => { langs[c] = true; });
    if (RU_WORDS.test(text)) langs.ru = true;
    if (ORIGINAL.test(all)) original = true;

    const named = [(/^\s*\[[^\]]*\]/.exec(text) || [''])[0], tail].concat(voices).join(' ; ');       // «[AniLibria] …» or behind the name
    STUDIO_RES.some((r, i) => { if (!r.test(named)) return false; studio = ALL_STUDIOS[i]; if (!langs.uk) langs.ru = true; return true; });
    if (!studio) studio = voices.filter(v => /^[^;|]{2,40}$/.test(v) && !KINDS.some(k => KIND_WORDS[k].test(v)) && !langCode(v) && !ORIGINAL.test(v) && !UK_WORDS.test(v))[0] || '';

    (f.categories || []).forEach(c => {
        const s = String(c);
        if (/субтитр/i.test(s)) return;
        if (/(?:^|[^а-яё])(?:наше\s+кино|наши\s+(?:фильмы|сериалы)|отечественн|русск(?:ие|ое)\s+(?:фильм|сериал|кино|мульт))/i.test(s)) { langs.ru = true; original = true; }
        if (/українськ|украинск/i.test(s)) langs.uk = ukrainian = true;
    });

    // a kind (or a voice the provider names) without a language beside it: the language the title (or the voice) is written in
    const any = KINDS.some(k => kinds[k]) || VOICE_OVER.test(own) || (!!studio && !Object.keys(langs).length), written = title + ' ' + voices.join(' ');
    if (any && !langs.ru && !langs.uk && /[Ѐ-ӿ]/.test(written)) langs[/[іїєґ]/i.test(written) && !/[ыэъё]/i.test(written) ? 'uk' : 'ru'] = true;
    if (langs.uk && !langs.ru && !ukrainian && !UK_WRITTEN.test(title)) {
        const items = bareItems(tail, /[Ѐ-ӿ]/.test(title));
        // the first kind is the Russian one's: «MVO + Dub (Ukr)» is no Russian dub
        if (items.length) { langs.ru = true; const own = kindsIn(items.join(' + ')); KINDS.forEach(k => { kinds[k] = own.indexOf(k) >= 0; }); }
    }
    if (coded) langs.ru = true;
    if (!langs.ru && !langs.uk) Object.assign(kinds, foreign);
    return {
        langs: Object.keys(langs).sort((a, b) => (b === 'ru') - (a === 'ru') || (b === 'uk') - (a === 'uk')).slice(0, 8),
        kinds: KINDS.filter(k => kinds[k]), original: original, studio: studio.slice(0, 64)
    };
}

module.exports = { detectDubbing: detectDubbing, KINDS: KINDS, withoutSubs: withoutSubs, withoutEpisodeName: withoutEpisodeName };
