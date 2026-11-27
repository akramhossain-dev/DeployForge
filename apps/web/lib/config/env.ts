export const webConfig = {
    apiUrl: process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3001',
} as const;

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
