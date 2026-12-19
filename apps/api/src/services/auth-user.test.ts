import { describe, expect, it } from 'vitest';
import { toAuthenticatedUser } from './auth-user';

describe('toAuthenticatedUser', () => {
    it('marks email credentials connected when the database user has a password', () => {
        const user = toAuthenticatedUser({
            id: 'user-1',
            email: 'oauth@example.com',
            githubId: 'github-1',
            googleId: 'google-1',
            passwordHash: '$argon2id$secret-hash',
        });

        expect(user.connectedProviders).toEqual({
            github: true,
            google: true,
            local: true,
        });
        expect(user).not.toHaveProperty('passwordHash');
    });

    it('preserves an already-derived local credential state from the session cache', () => {
        const user = toAuthenticatedUser({
            id: 'user-1',
            email: 'oauth@example.com',
            githubId: 'github-1',
            googleId: null,
            connectedProviders: {
                github: true,
                google: false,
                local: true,
            },
        });

        expect(user.connectedProviders.local).toBe(true);
    });
});
