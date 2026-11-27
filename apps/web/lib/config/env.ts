const rawApiUrl = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3001';

export const webConfig = {
    get apiUrl(): string {
        if (
            typeof window !== 'undefined' &&
            !['localhost', '127.0.0.1'].includes(window.location.hostname) &&
            /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/.test(rawApiUrl)
        ) {
            return '/api';
        }
        return rawApiUrl;
    },
};

export function resolveWsUrl(path: string): string {
    const base = webConfig.apiUrl.replace(/\/+$/, '');
    const normalizedPath = path.startsWith('/') ? path : `/${path}`;
    if (base.startsWith('http://') || base.startsWith('https://')) {
        return `${base.replace(/^http/, 'ws')}${normalizedPath}`;
    }
    if (typeof window !== 'undefined') {
        const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        return `${protocol}//${window.location.host}${base}${normalizedPath}`;
    }
    return `ws://localhost:3001${normalizedPath}`;
}
