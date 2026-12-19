type ConnectedProviders = {
    google: boolean;
    github: boolean;
    local: boolean;
};

type AuthenticatableUser = {
    passwordHash?: string | null;
    googleId?: string | null;
    githubId?: string | null;
    connectedProviders?: Partial<ConnectedProviders>;
    [key: string]: unknown;
};

export function toAuthenticatedUser<T extends AuthenticatableUser>(
    user: T,
): Omit<T, 'passwordHash' | 'connectedProviders'> & { connectedProviders: ConnectedProviders } {
    const { passwordHash, connectedProviders, ...safeUser } = user;

    return {
        ...safeUser,
        connectedProviders: {
            google: connectedProviders?.google ?? Boolean(user.googleId),
            github: connectedProviders?.github ?? Boolean(user.githubId),
            local: connectedProviders?.local ?? Boolean(passwordHash),
        },
    } as Omit<T, 'passwordHash' | 'connectedProviders'> & { connectedProviders: ConnectedProviders };
}
