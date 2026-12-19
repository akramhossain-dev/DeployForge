import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    findUser: vi.fn(),
    updateUsers: vi.fn(),
    hashPassword: vi.fn(),
    assertStrong: vi.fn(),
    deleteSessions: vi.fn(),
    clearPattern: vi.fn(),
    createAudit: vi.fn(),
}));

vi.mock('@deployforge/database', () => ({
    default: {
        user: { findUnique: mocks.findUser, updateMany: mocks.updateUsers },
        session: { deleteMany: mocks.deleteSessions },
        auditLog: { create: mocks.createAudit },
    },
}));

vi.mock('@deployforge/security', () => ({
    PasswordService: {
        assertStrong: mocks.assertStrong,
        hash: mocks.hashPassword,
    },
}));

vi.mock('@deployforge/mail', () => ({ MailService: class {} }));
vi.mock('../config/env', () => ({
    config: { email: { smtp: {} }, app: { appUrl: 'http://localhost:3000' } },
}));
vi.mock('../utils/logger', () => ({
    logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
vi.mock('./cache.service', () => ({
    CacheService: { clearPattern: mocks.clearPattern, del: vi.fn(), get: vi.fn(), set: vi.fn() },
}));

import { AccountService } from './account.service';

describe('AccountService.setPassword', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.hashPassword.mockResolvedValue('$argon2id$hashed');
        mocks.updateUsers.mockResolvedValue({ count: 1 });
        mocks.deleteSessions.mockResolvedValue({ count: 1 });
        mocks.createAudit.mockResolvedValue({ id: 'audit-1' });
    });

    it('sets the first local password for a verified OAuth user and revokes sessions', async () => {
        mocks.findUser.mockResolvedValue({
            id: 'user-1',
            email: 'oauth@example.com',
            isVerified: true,
            passwordHash: null,
            githubId: 'github-1',
            googleId: null,
        });

        await AccountService.setPassword('user-1', 'StrongPassword1!');

        expect(mocks.assertStrong).toHaveBeenCalledWith('StrongPassword1!');
        expect(mocks.updateUsers).toHaveBeenCalledWith({
            where: { id: 'user-1', passwordHash: null },
            data: { passwordHash: '$argon2id$hashed' },
        });
        expect(mocks.deleteSessions).toHaveBeenCalledWith({ where: { userId: 'user-1' } });
    });

    it('refuses to replace an existing password without current-password verification', async () => {
        mocks.findUser.mockResolvedValue({
            id: 'user-1',
            email: 'oauth@example.com',
            isVerified: true,
            passwordHash: '$argon2id$existing',
            githubId: 'github-1',
            googleId: null,
        });

        await expect(AccountService.setPassword('user-1', 'StrongPassword1!')).rejects.toMatchObject({
            statusCode: 409,
            errorCode: 'PASSWORD_ALREADY_SET',
        });
        expect(mocks.updateUsers).not.toHaveBeenCalled();
    });

    it('rejects password setup when the OAuth email is not verified', async () => {
        mocks.findUser.mockResolvedValue({
            id: 'user-1',
            email: 'oauth@example.com',
            isVerified: false,
            passwordHash: null,
            githubId: 'github-1',
            googleId: null,
        });

        await expect(AccountService.setPassword('user-1', 'StrongPassword1!')).rejects.toMatchObject({
            statusCode: 403,
            errorCode: 'OAUTH_ACCOUNT_REQUIRED',
        });
        expect(mocks.hashPassword).not.toHaveBeenCalled();
    });

    it('prevents concurrent first-password requests from overwriting each other', async () => {
        mocks.findUser.mockResolvedValue({
            id: 'user-1',
            email: 'oauth@example.com',
            isVerified: true,
            passwordHash: null,
            githubId: null,
            googleId: 'google-1',
        });
        mocks.updateUsers.mockResolvedValue({ count: 0 });

        await expect(AccountService.setPassword('user-1', 'StrongPassword1!')).rejects.toMatchObject({
            statusCode: 409,
            errorCode: 'PASSWORD_ALREADY_SET',
        });
        expect(mocks.deleteSessions).not.toHaveBeenCalled();
    });
});
