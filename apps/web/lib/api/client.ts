import { useAuthStore } from '@/lib/store/useAuthStore';
import { useAdminAuthStore } from '@/lib/store/useAdminAuthStore';
import { webConfig } from '@/lib/config/env';

export type ApiErrorShape = {
    success: false;
    message: string;
    context?: string;
    errorCode?: string;
    stage?: string;
    requestId?: string;
    details?: Record<string, unknown>;
};

export class ApiError extends Error {
    status: number;
    context?: string;
    errorCode?: string;
    stage?: string;
    requestId?: string;
    details?: Record<string, unknown>;

    constructor(message: string, status: number, context?: string, errorCode?: string, options: { stage?: string; requestId?: string; details?: Record<string, unknown> } = {}) {
        super(message);
        this.name = 'ApiError';
        this.status = status;
        this.context = context;
        this.errorCode = errorCode;
        this.stage = options.stage;
        this.requestId = options.requestId;
        this.details = options.details;
    }
}

export type ApiResponse<T> = {
    success?: boolean;
    data?: T;
    message?: string;
} & T;

const unsafeMethods = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
let csrfToken: string | null = null;

export type ApiRequestInit = RequestInit & {
    timeoutMs?: number;
};

function handleUnauthorized(path: string) {
    if (typeof window === 'undefined') return;

    document.cookie = 'accessToken=; Path=/; Max-Age=0; SameSite=Lax';
    document.cookie = 'refreshToken=; Path=/; Max-Age=0; SameSite=Lax';

    if (path.startsWith('/admin')) {
        document.cookie = 'adminAccessToken=; Path=/; Max-Age=0; SameSite=Lax';
        useAdminAuthStore.getState().logoutAdmin();
        if (!window.location.pathname.startsWith('/admin/login')) {
            window.location.assign(new URL('/admin/login', window.location.origin));
        }
        return;
    }

    useAuthStore.getState().logout();
    const publicPaths = ['/login', '/register', '/forgot-password', '/reset-password', '/verify-email', '/about', '/features', '/docs', '/contact', '/terms', '/privacy-policy'];
    const currentPath = window.location.pathname;
    const isPublicPath = currentPath === '/' || publicPaths.some((p) => currentPath.startsWith(p));
    
    if (!isPublicPath) {
        window.location.assign(new URL('/', window.location.origin));
    }
}

async function parseResponse(response: Response) {
    const contentType = response.headers.get('content-type') || '';
    if (!contentType.includes('application/json')) {
        return response.text();
    }
    return response.json();
}

function readCookie(name: string) {
    if (typeof document === 'undefined') return null;
    return document.cookie
        .split(';')
        .map((cookie) => cookie.trim())
        .find((cookie) => cookie.startsWith(`${name}=`))
        ?.slice(name.length + 1) || null;
}

async function ensureCsrfToken(force = false) {
    if (typeof window === 'undefined') return null;
    if (!force) {
        csrfToken = csrfToken || readCookie('csrfToken');
        if (csrfToken) return csrfToken;
    } else {
        csrfToken = null;
    }

    try {
        const response = await fetch(`${webConfig.apiUrl}/auth/csrf`, {
            method: 'GET',
            cache: 'no-store',
            credentials: 'include',
        });
        const payload = await parseResponse(response).catch(() => null);
        if (!response.ok) return null;

        csrfToken = payload?.data?.csrfToken || readCookie('csrfToken');
        return csrfToken;
    } catch {
        return null;
    }
}

function apiErrorCode(payload: any) {
    return payload?.error?.code || payload?.errorCode || null;
}

async function request<T>(path: string, init: ApiRequestInit = {}, hasRetried = false): Promise<T> {
    const { timeoutMs = 15000, ...fetchInit } = init;
    const headers = new Headers(init.headers);
    const method = (init.method || 'GET').toUpperCase();
    const isFormData = typeof FormData !== 'undefined' && init.body instanceof FormData;

    if (!headers.has('Content-Type') && init.body && !isFormData) {
        headers.set('Content-Type', 'application/json');
    }

    if (unsafeMethods.has(method)) {
        const token = await ensureCsrfToken();
        if (token) headers.set('X-CSRF-Token', token);
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    let response: Response;
    try {
        response = await fetch(`${webConfig.apiUrl}${path}`, {
            ...fetchInit,
            headers,
            cache: 'no-store',
            credentials: 'include',
            signal: controller.signal,
        });
    } catch (error: any) {
        if (error.name === 'AbortError') {
            throw new ApiError('Request timed out. Please try again.', 0, undefined, 'TIMEOUT');
        }
        throw new ApiError('Network connection error. Please check your internet connection.', 0, undefined, 'NETWORK_ERROR');
    } finally {
        clearTimeout(timeoutId);
    }

    const payload = await parseResponse(response).catch(() => null);

    if (!response.ok) {
        const canRefresh = response.status === 401
            && !hasRetried
            && !path.startsWith('/auth/login')
            && !path.startsWith('/auth/refresh')
            && !path.startsWith('/auth/logout')
            && !path.startsWith('/admin');

        if (canRefresh) {
            try {
                await request('/auth/refresh', { method: 'POST' }, true);
            } catch (error) {
                handleUnauthorized(path);
                if (error instanceof ApiError && error.status === 401) {
                    throw new ApiError('Authentication required', 401, error.context, error.errorCode);
                }
                throw error;
            }
            return request<T>(path, init, true);
        }

        if (response.status === 403 && apiErrorCode(payload) === 'CSRF_TOKEN_INVALID' && !hasRetried) {
            csrfToken = null;
            if (typeof document !== 'undefined') {
                document.cookie = 'csrfToken=; Path=/; Max-Age=0; SameSite=Lax';
            }
            await ensureCsrfToken(true);
            return request<T>(path, init, true);
        }

        const apiError: ApiErrorShape = {
            success: false,
            message: payload?.error?.message || payload?.message || 'Something went wrong. Please try again.',
            context: payload?.context,
            errorCode: payload?.error?.code || payload?.errorCode,
            stage: payload?.error?.stage,
            requestId: payload?.error?.requestId || response.headers.get('x-request-id') || undefined,
            details: payload?.error?.details,
        };

        if (response.status === 500 && (!payload || !payload.error?.message)) {
            apiError.message = 'Internal Server Error';
        }

        const isExpectedSignedOutResponse = response.status === 401
            && (path === '/auth/me' || path === '/auth/refresh');

        if (typeof window !== 'undefined' && process.env.NODE_ENV === 'development' && !isExpectedSignedOutResponse) {
            const details = { method, path, status: response.status, message: apiError.message, context: apiError.context };
            if (response.status >= 500) {
                console.error('[api:error]', details);
            } else {
                console.warn('[api:request-rejected]', details);
            }
        }

        if (response.status === 401 && !path.startsWith('/auth/login') && !path.startsWith('/admin/login')) {
            handleUnauthorized(path);
        }

        throw new ApiError(apiError.message, response.status, apiError.context, apiError.errorCode, {
            stage: apiError.stage,
            requestId: apiError.requestId,
            details: apiError.details,
        });
    }

    if (payload && typeof payload === 'object' && 'data' in payload) {
        return payload.data as T;
    }

    return payload as T;
}

export const api = {
    get baseUrl() {
        return webConfig.apiUrl;
    },
    get: <T>(path: string, init?: ApiRequestInit) => request<T>(path, { ...init, method: 'GET' }),
    post: <T>(path: string, body?: unknown, init?: ApiRequestInit) =>
        request<T>(path, { ...init, method: 'POST', body: typeof FormData !== 'undefined' && body instanceof FormData ? body : body ? JSON.stringify(body) : undefined }),
    put: <T>(path: string, body?: unknown, init?: ApiRequestInit) =>
        request<T>(path, { ...init, method: 'PUT', body: body ? JSON.stringify(body) : undefined }),
    patch: <T>(path: string, body?: unknown, init?: ApiRequestInit) =>
        request<T>(path, { ...init, method: 'PATCH', body: body ? JSON.stringify(body) : undefined }),
    delete: <T>(path: string, body?: unknown, init?: ApiRequestInit) =>
        request<T>(path, { ...init, method: 'DELETE', body: body ? JSON.stringify(body) : undefined }),
};

export default api;
