import { describe, expect, it } from 'vitest';
import { EnvironmentService } from './environment.service';

describe('EnvironmentService.syncDomainVariables', () => {
    it('moves known application URLs and callbacks to the new domain', () => {
        const env = {
            version: 2 as const,
            files: [{
                path: '.env',
                variables: {
                    APP_URL: 'https://old.example.com',
                    API_URL: 'https://old.example.com/api',
                    NEXT_PUBLIC_API_URL: '/api',
                    GITHUB_CALLBACK_URL: 'https://old.example.com/api/auth/github/callback',
                    GOOGLE_CALLBACK_URL: 'https://old.example.com/api/auth/google/callback',
                    DOMAIN: 'old.example.com',
                    DATABASE_URL: 'postgresql://deployforge:secret@db:5432/deployforge',
                },
            }],
        };

        const result = EnvironmentService.syncDomainVariables(env, 'old.example.com', 'app.example.com');
        const variables = result.files[0].variables;

        expect(variables.APP_URL).toBe('https://app.example.com');
        expect(variables.API_URL).toBe('https://app.example.com/api');
        expect(variables.NEXT_PUBLIC_API_URL).toBe('/api');
        expect(variables.GITHUB_CALLBACK_URL).toBe('https://app.example.com/api/auth/github/callback');
        expect(variables.GOOGLE_CALLBACK_URL).toBe('https://app.example.com/api/auth/google/callback');
        expect(variables.DOMAIN).toBe('app.example.com');
        expect(variables.DATABASE_URL).toBe('postgresql://deployforge:secret@db:5432/deployforge');
    });

    it('updates matching old-domain URLs in nested env files without changing unrelated URLs', () => {
        const env = {
            version: 2 as const,
            files: [
                { path: '.env', variables: { CUSTOM_CALLBACK: 'https://old.example.com/oauth/return' } },
                { path: 'apps/web/.env.production', variables: { DOCS_URL: 'https://docs.example.com' } },
            ],
        };

        const result = EnvironmentService.syncDomainVariables(env, 'old.example.com', 'new.example.com');

        expect(result.files[0].variables.CUSTOM_CALLBACK).toBe('https://new.example.com/oauth/return');
        expect(result.files[1].variables.DOCS_URL).toBe('https://docs.example.com');
        expect(env.files[0].variables.CUSTOM_CALLBACK).toBe('https://old.example.com/oauth/return');
    });
});
