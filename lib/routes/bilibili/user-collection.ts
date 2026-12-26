import NotFoundError from '@/errors/types/not-found';
import type { Route } from '@/types';
import got from '@/utils/got';
import logger from '@/utils/logger';
import type { Page } from '@/utils/playwright';
import { getPlaywrightPage } from '@/utils/playwright';
import { queryToBoolean } from '@/utils/readable-social';
import { getRouteLimit } from '@/utils/route-limit';
import { parseDate } from '@/utils/time';

import cache from './cache';
import utils from './utils';

export const route: Route = {
    path: '/user/collection/:uid/:sid/:embed?/:sortReverse?/:page?',
    categories: ['social-media'],
    example: '/bilibili/user/collection/245645656/529166',
    parameters: {
        uid: '用户 id, 可在 UP 主主页中找到',
        sid: '合集 id, 可在合集页面的 URL 中找到',
        embed: '默认为开启内嵌视频, 任意值为关闭',
        sortReverse: '默认:默认排序 1:升序排序',
        page: '兼容旧链接，始终返回第一页',
    },
    features: {
        requireConfig: false,
        requirePuppeteer: true,
        antiCrawler: false,
        supportBT: false,
        supportPodcast: false,
        supportScihub: false,
    },
    radar: [
        {
            source: ['space.bilibili.com/:uid/lists/:sid'],
            target: '/user/collection/:uid/:sid',
        },
    ],
    name: 'UP 主频道的合集',
    maintainers: ['shininome', 'cscnk52'],
    handler,
};

interface CollectionArchive {
    aid: number;
    bvid?: string;
    title: string;
    pic: string;
    pubdate: number;
}

interface CollectionData {
    archives?: CollectionArchive[];
    meta?: {
        mid: number;
        name: string;
    };
}

interface CollectionResponse {
    code?: number;
    message?: string;
    data?: CollectionData;
}

const collectionPagePath = '/x/polymer/web-space/seasons_archives_list';
const allowedBrowserRequestTypes = new Set(['document', 'script', 'xhr', 'fetch', 'image', 'font', 'stylesheet', 'other']);
const browserResponseTimeout = 20000;
const browserCloseTimeout = 90000;

async function applyCookie(page: Page, cookie: string) {
    const cookies = cookie
        .split(';')
        .map((item) => item.trim())
        .filter(Boolean)
        .map((item) => {
            const equalIndex = item.indexOf('=');
            if (equalIndex <= 0) {
                return;
            }

            return {
                name: item.slice(0, equalIndex).trim(),
                value: item.slice(equalIndex + 1).trim(),
                domain: '.bilibili.com',
                path: '/',
            };
        })
        .filter((item) => item !== undefined);

    if (cookies.length > 0) {
        await page.context().addCookies(cookies);
    }
}

async function fetchCollectionFromBrowser(uid: number, sid: number): Promise<CollectionData> {
    const url = `https://space.bilibili.com/${uid}/lists/${sid}?type=season`;
    const cookie = cache.getConfiguredCookie();
    const { page, destroy } = await getPlaywrightPage(url, {
        closeTimeout: browserCloseTimeout,
        noGoto: true,
        onBeforeLoad: async (page) => {
            if (cookie) {
                await applyCookie(page, cookie);
            }

            await page.route('**/*', (route) => {
                const request = route.request();
                return allowedBrowserRequestTypes.has(request.resourceType()) ? route.continue() : route.abort();
            });
        },
        gotoConfig: { waitUntil: 'domcontentloaded' },
    });

    try {
        const responsePromise = page.waitForResponse(
            (response) => {
                const request = response.request();
                return response.url().includes(collectionPagePath) && request.method() === 'GET' && (request.resourceType() === 'xhr' || request.resourceType() === 'fetch');
            },
            { timeout: browserResponseTimeout }
        );

        try {
            await page.goto(url, { waitUntil: 'domcontentloaded', timeout: browserResponseTimeout });
        } catch (error) {
            logger.warn(`[bilibili/user-collection] browser navigation did not finish: ${error}`);
        }

        const response = await responsePromise;
        if (response.status() !== 200) {
            throw new Error(`Bilibili browser mode returned unexpected collection API status ${response.status()}`);
        }

        const data: CollectionResponse = await response.json();
        if (data.code) {
            throw new Error(`Got error code ${data.code} while fetching collection in browser mode: ${data.message}`);
        }

        return data.data ?? {};
    } finally {
        await destroy();
    }
}

async function handler(ctx) {
    const uid = Number.parseInt(ctx.req.param('uid'));
    const sid = Number.parseInt(ctx.req.param('sid'));
    const embed = queryToBoolean(ctx.req.param('embed') || 'true');
    const sortReverse = Number.parseInt(ctx.req.param('sortReverse')) === 1;
    const limit = getRouteLimit(ctx, 25);

    const link = `https://space.bilibili.com/${uid}/lists/${sid}?type=season`;
    let username = String(uid);
    let face: string | undefined;
    try {
        const [cardName, cardFace] = await cache.getUsernameAndFaceFromUID(uid);
        username = cardName || username;
        face = cardFace;
    } catch (error) {
        logger.warn(`[bilibili/user-collection] failed to fetch user profile: ${error}`);
    }

    const locale = encodeURIComponent(JSON.stringify({ c_locale: { language: 'zh', script: 'Hans' }, always_translate: false }));
    const device = encodeURIComponent(JSON.stringify({ platform: 'web', device: 'pc', spmid: '333.1387', mobi_app: 'web_cn' }));
    const host = `https://api.bilibili.com/x/polymer/web-space/seasons_archives_list?mid=${uid}&season_id=${sid}&sort_reverse=${sortReverse}&page_num=1&page_size=${limit}&web_location=333.1387&x-bili-locale-json=${locale}&x-bili-device-req-json=${device}`;

    let data: CollectionData | undefined;
    try {
        const response = await got(host, {
            headers: {
                Referer: link,
                origin: 'https://space.bilibili.com',
                Cookie: await cache.getCookie(),
            },
        });
        data = response.data.data;
    } catch (error) {
        logger.warn(`[bilibili/user-collection] direct API failed, falling back to browser: ${error}`);
        data = await fetchCollectionFromBrowser(uid, sid);
    }

    // The API ignores `mid`, so a series id may resolve to another user's season.
    if (!data?.archives || data.meta?.mid !== uid) {
        throw new NotFoundError(`Bilibili collection ${sid} was not found or has no available archive list`);
    }

    const archives = data.archives.slice(0, limit);

    return {
        title: `${username} 的 bilibili 合集 ${data.meta.name}`,
        link,
        description: `${username} 的 bilibili 合集`,
        image: face ?? undefined,
        logo: face ?? undefined,
        icon: face ?? undefined,
        item: archives.map((item) => ({
            title: item.title,
            description: utils.renderUGCDescription(embed, item.pic, '', String(item.aid), undefined, item.bvid),
            pubDate: parseDate(item.pubdate, 'X'),
            link: item.pubdate > utils.bvidTime && item.bvid ? `https://www.bilibili.com/video/${item.bvid}` : `https://www.bilibili.com/video/av${item.aid}`,
            author: username,
        })),
    };
}
