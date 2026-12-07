// SPDX-License-Identifier: MIT
'use strict';
// FIXTURE catalogue for the FAKE Core (dev/fake_core.js). Everything is invented and generated
// deterministically from a seed: titles from word lists, ids in ranges TMDB does not use for these
// fixtures' purposes (900001+ movies, 950001+ shows, 990001+ persons), image paths "/fake_*.png".
// No real titles, people, trackers, hosts or keys.

const MOVIE_BASE = 900001, SHOW_BASE = 950001, PERSON_BASE = 990001;

// Invented genre list (ids are ours, not TMDB's).
const GENRES = [
    [1, 'Драма', 'Drama'], [2, 'Комедия', 'Comedy'], [3, 'Фантастика', 'Science fiction'], [4, 'Приключения', 'Adventure'],
    [5, 'Детектив', 'Mystery'], [6, 'Мультфильм', 'Animation'], [7, 'Документальный', 'Documentary'], [8, 'Триллер', 'Thriller'],
    [9, 'Семейный', 'Family'], [10, 'История', 'History'], [11, 'Музыка', 'Music'], [12, 'Вестерн', 'Western']
];

const ADJ = [['Северный', 'Northern'], ['Тихий', 'Quiet'], ['Стеклянный', 'Glass'], ['Последний', 'Last'], ['Далёкий', 'Distant'],
    ['Бумажный', 'Paper'], ['Лунный', 'Lunar'], ['Солёный', 'Salt'], ['Медный', 'Copper'], ['Зимний', 'Winter'],
    ['Летний', 'Summer'], ['Ночной', 'Night'], ['Пыльный', 'Dusty'], ['Новый', 'New'], ['Седьмой', 'Seventh']];
const NOUN = [['маяк', 'Lighthouse'], ['сад', 'Orchard'], ['поезд', 'Train'], ['берег', 'Shore'], ['город', 'Town'],
    ['мост', 'Bridge'], ['архив', 'Archive'], ['оркестр', 'Orchestra'], ['перевал', 'Pass'], ['телескоп', 'Telescope'],
    ['остров', 'Island'], ['колодец', 'Well'], ['рейс', 'Flight'], ['двор', 'Yard'], ['компас', 'Compass']];
const FIRST = ['Анна', 'Борис', 'Вера', 'Глеб', 'Дина', 'Егор', 'Жанна', 'Илья', 'Кира', 'Лев', 'Мира', 'Нил', 'Ольга', 'Пётр', 'Роза', 'Савва'];
const LAST = ['Fixturova', 'Fakeman', 'Testerov', 'Mockridge', 'Stubbs', 'Placeholderov', 'Samplewood', 'Dummington'];
const SENT = [
    'Небольшая команда отправляется туда, где карты заканчиваются.',
    'Старый смотритель хранит тайну, о которой никто не спрашивал.',
    'Один длинный день меняет жизнь целого квартала.',
    'Письма приходят на адрес, которого больше нет.',
    'Каждую зиму город ждёт поезда, который не приходит.',
    'Двое соседей случайно находят карту под полом.',
    'Это вымышленное описание для тестов интерфейса.'
];

// [origin country, original language] by position; some animation titles are Japanese (the «Аниме» types)
const ORIGIN = [['US', 'en'], ['GB', 'en'], ['FR', 'fr'], ['RU', 'ru'], ['US', 'en']];

/** Deterministic PRNG (mulberry32). */
function rng(seed) {
    let a = seed >>> 0;
    return function () {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}
const pick = (r, list) => list[Math.floor(r() * list.length)];

function overview(r, n) {
    const out = [];
    for (let i = 0; i < n; i++) out.push(pick(r, SENT));
    return out.join(' ');
}

function build(seed) {
    const r = rng(seed || 7);
    const persons = [];
    for (let i = 0; i < 40; i++) {
        const id = PERSON_BASE + i;
        persons.push({
            personId: id, name: FIRST[i % FIRST.length] + ' ' + LAST[(i * 3) % LAST.length],
            biography: overview(r, 3), birthday: (1940 + (i * 7) % 60) + '-0' + (1 + i % 9) + '-1' + (i % 9),
            placeOfBirth: 'Fixture City ' + (1 + i % 5), profilePath: '/fake_profile_p' + id + '.png',
            knownFor: i % 4 === 0 ? 'Directing' : 'Acting', credits: []
        });
    }
    const titleOf = (i, k) => {
        const a = ADJ[(i * 7 + k) % ADJ.length], n = NOUN[(i * 11 + k * 3) % NOUN.length];
        return { ru: a[0] + ' ' + n[0], en: 'The ' + a[1] + ' ' + n[1] };
    };
    const movies = [];
    for (let i = 0; i < 80; i++) {
        const id = MOVIE_BASE + i, t = titleOf(i, 0), year = 1950 + (i * 13) % 75;
        const g = [GENRES[i % GENRES.length][0], GENRES[(i * 5 + 3) % GENRES.length][0]].filter((v, j, a) => a.indexOf(v) === j);
        const org = i % 12 === 10 ? ['JP', 'ja'] : ORIGIN[i % ORIGIN.length];
        movies.push({
            tmdbType: 'movie', tmdbId: id, title: t.ru + (i >= 15 ? ' ' + (i + 1) : ''), originalTitle: t.en + (i >= 15 ? ' ' + (i + 1) : ''),
            originalLanguage: org[1], originCountry: org[0], year: year, releaseDate: year + '-0' + (1 + i % 9) + '-15', runtimeMin: 80 + (i * 17) % 70,
            genreIds: g, overview: i === 3 ? overview(r, 60) : overview(r, 2 + i % 3), tagline: i % 3 ? '' : 'Вымышленный слоган ' + (i + 1),
            rating: Math.round((4 + r() * 5.5) * 10) / 10, voteCount: Math.floor(r() * 20000), certification: ['0+', '6+', '12+', '16+', '18+'][i % 5],
            status: 'Released', posterPath: '/fake_poster_m' + id + '.png', backdropPath: '/fake_backdrop_m' + id + '.png',
            cast: [], crew: [], popularity: r(), collection: i % 20 === 0 ? { collectionId: 980001 + i, name: 'Коллекция ' + t.ru } : null
        });
    }
    const shows = [];
    for (let i = 0; i < 24; i++) {
        const id = SHOW_BASE + i, t = titleOf(i, 5), year = 1990 + (i * 3) % 35;
        const nSeasons = i === 0 ? 1 : 1 + i % 4;
        const seasons = [];
        for (let s = 1; s <= nSeasons; s++) {
            const count = i === 0 ? 120 : 6 + (i + s * 5) % 19;            // show 0: a 120-episode season (paging)
            const episodes = [];
            for (let e = 1; e <= count; e++) {
                episodes.push({
                    episode: e, name: 'Эпизод ' + e, overview: overview(r, 1 + e % 2),
                    airDate: (year + s - 1) + '-' + (e % 12 < 9 ? '0' : '') + (1 + e % 12) + '-1' + (e % 9), runtimeMin: 22 + (e * 7) % 40,
                    stillPath: '/fake_still_t' + id + '_s' + s + 'e' + e + '.png', rating: Math.round((5 + r() * 4.5) * 10) / 10
                });
            }
            seasons.push({ season: s, name: 'Сезон ' + s, overview: overview(r, 2), airDate: (year + s - 1) + '-09-01', posterPath: '/fake_poster_t' + id + '_s' + s + '.png', episodes: episodes });
        }
        const org = i % 12 === 3 ? ['JP', 'ja'] : ORIGIN[i % ORIGIN.length];
        shows.push({
            tmdbType: 'tv', tmdbId: id, title: t.ru + ' (сериал)', originalTitle: t.en + ' (series)', originalLanguage: org[1], originCountry: org[0], year: year,
            releaseDate: year + '-09-01', runtimeMin: 45, genreIds: [GENRES[(i + 2) % GENRES.length][0]], overview: overview(r, 3),
            tagline: '', rating: Math.round((5 + r() * 4.5) * 10) / 10, voteCount: Math.floor(r() * 9000), certification: '16+',
            status: i % 3 ? 'Returning Series' : 'Ended', posterPath: '/fake_poster_t' + id + '.png', backdropPath: '/fake_backdrop_t' + id + '.png',
            cast: [], crew: [], popularity: r(), seasons: seasons
        });
    }
    // credits
    movies.concat(shows).forEach((m, i) => {
        for (let k = 0; k < 8; k++) {
            const p = persons[(i * 5 + k * 3) % persons.length];
            m.cast.push({ personId: p.personId, name: p.name, character: 'Персонаж ' + (k + 1), profilePath: p.profilePath });
            if (p.credits.length < 60) p.credits.push({ tmdbType: m.tmdbType, tmdbId: m.tmdbId, character: 'Персонаж ' + (k + 1) });
        }
        const d = persons[(i * 4) % persons.length];
        m.crew.push({ personId: d.personId, name: d.name, job: m.tmdbType === 'tv' ? 'Creator' : 'Director', profilePath: d.profilePath });
    });
    return { movies: movies, shows: shows, persons: persons, genres: GENRES };
}

module.exports = { build: build, rng: rng, GENRES: GENRES, MOVIE_BASE: MOVIE_BASE, SHOW_BASE: SHOW_BASE, PERSON_BASE: PERSON_BASE };
