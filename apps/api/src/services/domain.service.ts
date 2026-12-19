import prisma from '@deployforge/database';
import { SSHService } from '@deployforge/vps';
import { EncryptionService } from '@deployforge/security';
import { config } from '../config/env';
import dns from 'dns';
import { promisify } from 'util';
import { Prisma } from '@deployforge/database';
import { queueTLSVerification } from '../utils/queue';
import { ReleaseService } from './release.service';
import { DeploymentService } from './deployment.service';
import { EnvironmentService } from './deployment/environment.service';

const resolveA = promisify(dns.resolve4);
const resolveCname = promisify(dns.resolveCname);
const encryptionService = new EncryptionService(config.encryption.key);

export class DomainService {
    static async changeDomainAndRedeploy(
        userId: string,
        deploymentId: string,
        domainName: string,
        options: { syncEnvironment?: boolean; redeploy?: boolean; correlationId?: string } = {},
    ) {
        const requestedDeployment = await prisma.deployment.findFirst({
            where: {
                id: deploymentId,
                OR: [
                    { userId },
                    { project: { OR: [
                        { userId },
                        { members: { some: { userId, role: { in: ['OWNER', 'ADMIN', 'DEVELOPER'] } } } },
                    ] } },
                ],
            },
            include: { project: { include: { activeRelease: true } } },
        });
        if (!requestedDeployment) throw domainError('domain_bind', 'Deployment not found', 'DEPLOYMENT_NOT_FOUND');

        const sourceDeploymentId = requestedDeployment.project.activeRelease?.deploymentId || requestedDeployment.id;
        const sourceDeployment = sourceDeploymentId === requestedDeployment.id
            ? requestedDeployment
            : await prisma.deployment.findUnique({
                where: { id: sourceDeploymentId },
                include: { project: { include: { activeRelease: true } } },
            });
        if (!sourceDeployment) throw domainError('domain_bind', 'Active deployment not found', 'DEPLOYMENT_NOT_FOUND');

        const shouldRedeploy = options.redeploy !== false;
        if (shouldRedeploy && sourceDeployment.sourceType !== 'github') {
            throw domainError('domain_bind', 'Automatic redeployment is only supported for GitHub deployments', 'REDEPLOY_NOT_SUPPORTED');
        }

        const cleanDomain = normalizeDomain(domainName);
        let deploymentEnv = EnvironmentService.getDecryptedEnv(sourceDeployment.env);
        if (options.syncEnvironment !== false) {
            deploymentEnv = EnvironmentService.syncDomainVariables(deploymentEnv, sourceDeployment.domain, cleanDomain);
            await prisma.deployment.update({
                where: { id: sourceDeployment.id },
                data: {
                    env: EnvironmentService.encryptEnv(deploymentEnv),
                    preflightWarningsAccepted: false,
                },
            });
        }

        const domain = await this.attachDomain(userId, sourceDeployment.id, cleanDomain);
        if (!shouldRedeploy) return { domain, deployment: null };

        const deployment = await DeploymentService.deployProject(userId, {
            type: 'github_repo',
            projectId: sourceDeployment.projectId,
            vpsId: sourceDeployment.vpsId,
            branch: sourceDeployment.branch || sourceDeployment.project.branch || 'main',
            skipWebhookRegistration: true,
            domainName: cleanDomain,
            env: deploymentEnv,
            mode: sourceDeployment.mode === 'sandbox' ? 'sandbox' : 'production',
            composeService: sourceDeployment.composeService || undefined,
            composePort: sourceDeployment.composePort || undefined,
            resourceTier: sourceDeployment.requestedResourceTier || undefined,
            correlationId: options.correlationId,
        });

        return { domain, deployment };
    }

    static async verifyDNS(domainName: string, expectedIp: string) {
        try {
            const addresses = await resolveA(domainName);
            return addresses.includes(expectedIp);
        } catch (err) {
            return false;
        }
    }

    static async verifyDNSDetailed(domainName: string, expectedIp: string) {
        const result: {
            isValid: boolean;
            resolvedIps: string[];
            cname: string | null;
            expectedIp: string;
            propagated: boolean;
            checkedAt: string;
        } = {
            isValid: false,
            resolvedIps: [],
            cname: null,
            expectedIp,
            propagated: false,
            checkedAt: new Date().toISOString(),
        };

        try {
            const addresses = await resolveA(domainName);
            result.resolvedIps = addresses;
            result.isValid = addresses.includes(expectedIp);
            result.propagated = result.isValid;
        } catch (_err) {
        }

        try {
            const cnames = await resolveCname(domainName);
            result.cname = cnames[0] || null;
        } catch (_err) {
        }

        return result;
    }

    static async attachDomain(userId: string, deploymentId: string, domainName: string) {
        const cleanDomain = normalizeDomain(domainName);
        const deployment = await prisma.deployment.findUnique({
            where: { id: deploymentId },
            include: { vps: true, domains: true, project: { include: { activeRelease: true } } },
        });
        if (!deployment) throw domainError('domain_bind', 'Deployment not found', 'DEPLOYMENT_NOT_FOUND');
        const routeDeploymentId = deployment.project.activeRelease?.deploymentId || deploymentId;
        
        const isOwner = deployment.userId === userId;
        const isMember = await prisma.projectMember.findFirst({
            where: {
                projectId: deployment.projectId,
                userId,
                role: { in: ['OWNER', 'ADMIN', 'DEVELOPER'] }
            }
        });
        if (!isOwner && !isMember) throw domainError('domain_bind', 'Unauthorized', 'UNAUTHORIZED');

        const existing = await prisma.domain.findFirst({
            where: {
                domainName: cleanDomain,
                deploymentId: { not: routeDeploymentId },
                deployment: { status: { not: 'DELETED' }, projectId: { not: deployment.projectId } },
            },
        });
        if (existing) throw domainError('domain_validation', 'Domain is already assigned to another deployment', 'DOMAIN_ALREADY_EXISTS');

        const vps = deployment.vps;
        if (!vps) throw domainError('domain_bind', 'The VPS linked to this deployment no longer exists.', 'VPS_NOT_FOUND');

        const ssh = new SSHService();
        try {
            const auth = vps.authType === 'key'
                ? { privateKey: this.decrypt(vps.encryptedPrivateKey!) }
                : { password: this.decrypt(vps.encryptedPassword!) };

            await ssh.connect({
                host: vps.ipAddress,
                port: vps.port,
                username: vps.username,
                ...auth,
            });

            await ssh.execute('docker network inspect deployforge-net >/dev/null 2>&1 || docker network create --driver bridge --subnet 172.28.0.0/16 deployforge-net');

            const routerId = `df-${deployment.projectId}`;
            const safeProjectName = deployment.project.name.toLowerCase().replace(/[^a-z0-9-]/g, '-');
            const shortDeployId = deploymentId.slice(0, 8);

            if (deployment.project.activeRelease) {
                await ReleaseService.updateDomainRoute(ssh, deployment.projectId, cleanDomain, routerId);
            } else if (deployment.status === 'RUNNING' && deployment.containerId) {
                const isStatic = deployment.type === 'STATIC' || ['STATIC', 'VITE_REACT', 'ASTRO'].includes(deployment.framework || '');

                if (isStatic) {
                    const staticContainerName = `df-static-${safeProjectName}-${shortDeployId}`;
                    const staticDir = `/home/${vps.username}/deployforge/projects/${deployment.projectId}/static/${deployment.lastStableVersion || shortDeployId}`;
                    await ssh.execute(`docker rm -f ${shellQuote(staticContainerName)} 2>/dev/null || true`);
                    const createStaticCmd = `docker run -d \\
                        --name ${shellQuote(staticContainerName)} \\
                        --restart unless-stopped \\
                        --network deployforge-net \\
                        --label "traefik.enable=true" \\
                        --label "traefik.http.routers.${routerId}.rule=Host(\`${cleanDomain}\`)" \\
                        --label "traefik.http.routers.${routerId}.entrypoints=websecure" \\
                        --label "traefik.http.routers.${routerId}.tls=true" \\
                        --label "traefik.http.routers.${routerId}.tls.certresolver=letsencrypt" \\
                        --label "traefik.http.services.${routerId}.loadbalancer.server.port=80" \\
                        -v ${shellQuote(staticDir)}:/usr/share/nginx/html:ro \\
                        nginx:1.27-alpine`;
                    const { stdout: newCId } = await ssh.execute(createStaticCmd);
                    if (newCId.trim()) {
                        await prisma.deployment.update({ where: { id: deploymentId }, data: { containerId: newCId.trim() } });
                    }
                } else if (!deployment.containerId.startsWith('compose:')) {
                    const { stdout: inspectOut } = await ssh.execute(`docker inspect --format '{{.Config.Image}}' ${shellQuote(deployment.containerId)}`).catch(() => ({ stdout: '' }));
                    const imageTag = inspectOut.trim();
                    if (imageTag) {
                        const dockerName = `df-${safeProjectName}-${shortDeployId}`;
                        const appPort = ['STATIC', 'VITE_REACT', 'ASTRO'].includes(deployment.framework || '') ? 80 : 3000;
                        await ssh.execute(`docker rm -f ${shellQuote(deployment.containerId)} 2>/dev/null || true`);
                        const envPath = `/etc/deployforge/env/${deployment.id}.env`;
                        const hasEnv = (await ssh.execute(`[ -f ${shellQuote(envPath)} ]`)).code === 0;
                        const envFlag = hasEnv ? ` --env-file ${shellQuote(envPath)}` : '';

                        const createCmd = `docker run -d \\
                            --name ${shellQuote(dockerName)} \\
                            --restart unless-stopped \\
                            --network deployforge-net \\
                            --label "traefik.enable=true" \\
                            --label "traefik.http.routers.${routerId}.rule=Host(\`${cleanDomain}\`)" \\
                            --label "traefik.http.routers.${routerId}.entrypoints=websecure" \\
                            --label "traefik.http.routers.${routerId}.tls=true" \\
                            --label "traefik.http.routers.${routerId}.tls.certresolver=letsencrypt" \\
                            --label "traefik.http.services.${routerId}.loadbalancer.server.port=${appPort}" \\
                            --security-opt no-new-privileges \\
                            --cap-drop ALL${envFlag} \\
                            ${shellQuote(imageTag)}`;
                        const { stdout: newCId } = await ssh.execute(createCmd);
                        if (newCId.trim()) {
                            await prisma.deployment.update({ where: { id: deploymentId }, data: { containerId: newCId.trim() } });
                        }
                    }
                }
            }

            try {
                const savedDomain = await prisma.$transaction(async (tx) => {
                    const conflict = await tx.domain.findFirst({
                        where: {
                            domainName: cleanDomain,
                            deploymentId: { not: routeDeploymentId },
                            deployment: { status: { not: 'DELETED' }, projectId: { not: deployment.projectId } },
                        },
                    });
                    if (conflict) throw domainError('domain_validation', 'Domain is already assigned to another deployment', 'DOMAIN_ALREADY_EXISTS');

                    await tx.domain.updateMany({
                        where: { deploymentId: routeDeploymentId, domainName: { not: cleanDomain } },
                        data: { status: 'DELETED' },
                    });
                    await tx.deployment.update({
                        where: { id: routeDeploymentId },
                        data: { domain: cleanDomain, hostType: 'domain' },
                    });

                    const current = await tx.domain.findUnique({ where: { domainName: cleanDomain } });
                    if (current) {
                        return tx.domain.update({
                            where: { id: current.id },
                            data: {
                                deploymentId: routeDeploymentId,
                                vpsId: vps.id,
                                domainName: cleanDomain,
                                status: 'ACTIVE',
                                sslStatus: 'PENDING',
                                sslVerifiedAt: null,
                                sslExpiresAt: null,
                                sslIssuer: null,
                                sslError: null,
                                sslRetryCount: 0,
                            },
                        });
                    }

                    return tx.domain.create({
                        data: {
                            deploymentId: routeDeploymentId,
                            vpsId: vps.id,
                            domainName: cleanDomain,
                            status: 'ACTIVE',
                            sslStatus: 'PENDING',
                        },
                    });
                });

                await queueTLSVerification(savedDomain.id);
                return savedDomain;
            } catch (err: any) {
                if (err?.code === 'P2002' || (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002')) {
                    throw domainError('domain_validation', 'Domain is already assigned to another deployment', 'DOMAIN_ALREADY_EXISTS');
                }
                throw err;
            }
        } finally {
            ssh.disconnect();
        }
    }

    static async removeDomain(userId: string, domainId: string) {
        const domain = await prisma.domain.findFirst({
            where: {
                id: domainId,
                OR: [
                    { deployment: { userId } },
                    {
                        deployment: {
                            project: {
                                OR: [
                                    { userId },
                                    { members: { some: { userId, role: { in: ['OWNER', 'ADMIN', 'DEVELOPER'] } } } }
                                ]
                            }
                        }
                    }
                ]
            },
            include: { vps: true, deployment: { include: { project: { include: { activeRelease: true } } } } },
        });
        if (!domain) throw Object.assign(new Error('Domain not found'), { statusCode: 404 });

        const vps = domain.vps;
        const deployment = domain.deployment;

        if (vps && deployment && (deployment.project.activeRelease || (deployment.status === 'RUNNING' && deployment.containerId))) {
            const ssh = new SSHService();
            try {
                const auth = vps.authType === 'key'
                    ? { privateKey: this.decrypt(vps.encryptedPrivateKey!) }
                    : { password: this.decrypt(vps.encryptedPassword!) };

                await ssh.connect({ host: vps.ipAddress, port: vps.port, username: vps.username, ...auth });

                const safeProjectName = deployment.project.name.toLowerCase().replace(/[^a-z0-9-]/g, '-');
                const shortDeployId = deployment.id.slice(0, 8);
                const fallbackDomain = `${safeProjectName}-${deployment.projectId.slice(0, 8)}.${vps.ipAddress}.sslip.io`;
                const routerId = `df-${deployment.projectId}`;
                const isStatic = deployment.type === 'STATIC' || ['STATIC', 'VITE_REACT', 'ASTRO'].includes(deployment.framework || '');

                if (deployment.project.activeRelease) {
                    await ReleaseService.updateDomainRoute(ssh, deployment.projectId, fallbackDomain, routerId);
                } else if (deployment.containerId && isStatic) {
                    const staticContainerName = `df-static-${safeProjectName}-${shortDeployId}`;
                    const staticDir = `/home/${vps.username}/deployforge/projects/${deployment.projectId}/static/${deployment.lastStableVersion || shortDeployId}`;
                    await ssh.execute(`docker rm -f ${shellQuote(staticContainerName)} 2>/dev/null || true`);
                    const createStaticCmd = `docker run -d \\
                        --name ${shellQuote(staticContainerName)} \\
                        --restart unless-stopped \\
                        --network deployforge-net \\
                        --label "traefik.enable=true" \\
                        --label "traefik.http.routers.${routerId}.rule=Host(\`${fallbackDomain}\`)" \\
                        --label "traefik.http.routers.${routerId}.entrypoints=websecure" \\
                        --label "traefik.http.routers.${routerId}.tls=true" \\
                        --label "traefik.http.routers.${routerId}.tls.certresolver=letsencrypt" \\
                        --label "traefik.http.services.${routerId}.loadbalancer.server.port=80" \\
                        -v ${shellQuote(staticDir)}:/usr/share/nginx/html:ro \\
                        nginx:1.27-alpine`;
                    const { stdout: newCId } = await ssh.execute(createStaticCmd);
                    if (newCId.trim()) {
                        await prisma.deployment.update({ where: { id: deployment.id }, data: { containerId: newCId.trim() } });
                    }
                } else if (deployment.containerId && !deployment.containerId.startsWith('compose:')) {
                    const { stdout: inspectOut } = await ssh.execute(`docker inspect --format '{{.Config.Image}}' ${shellQuote(deployment.containerId)}`).catch(() => ({ stdout: '' }));
                    const imageTag = inspectOut.trim();
                    if (imageTag) {
                        const dockerName = `df-${safeProjectName}-${shortDeployId}`;
                        const appPort = ['STATIC', 'VITE_REACT', 'ASTRO'].includes(deployment.framework || '') ? 80 : 3000;
                        await ssh.execute(`docker rm -f ${shellQuote(deployment.containerId)} 2>/dev/null || true`);
                        const envPath = `/etc/deployforge/env/${deployment.id}.env`;
                        const hasEnv = (await ssh.execute(`[ -f ${shellQuote(envPath)} ]`)).code === 0;
                        const envFlag = hasEnv ? ` --env-file ${shellQuote(envPath)}` : '';

                        const createCmd = `docker run -d \\
                            --name ${shellQuote(dockerName)} \\
                            --restart unless-stopped \\
                            --network deployforge-net \\
                            --label "traefik.enable=true" \\
                            --label "traefik.http.routers.${routerId}.rule=Host(\`${fallbackDomain}\`)" \\
                            --label "traefik.http.routers.${routerId}.entrypoints=websecure" \\
                            --label "traefik.http.routers.${routerId}.tls=true" \\
                            --label "traefik.http.routers.${routerId}.tls.certresolver=letsencrypt" \\
                            --label "traefik.http.services.${routerId}.loadbalancer.server.port=${appPort}" \\
                            --security-opt no-new-privileges \\
                            --cap-drop ALL${envFlag} \\
                            ${shellQuote(imageTag)}`;
                        const { stdout: newCId } = await ssh.execute(createCmd);
                        if (newCId.trim()) {
                            await prisma.deployment.update({ where: { id: deployment.id }, data: { containerId: newCId.trim() } });
                        }
                    }
                }
            } catch (error) {
                if (deployment.project.activeRelease) throw error;
            } finally {
                ssh.disconnect();
            }
        }

        await prisma.domain.update({ where: { id: domainId }, data: { status: 'DELETED' } });

        await prisma.deployment.updateMany({
            where: { id: domain.deploymentId, domain: domain.domainName },
            data: { domain: null, hostType: 'ip' },
        });

        return { warning: null };
    }

    static async issueSSL(userId: string, domainId: string) {
        const domain = await prisma.domain.findFirst({
            where: {
                id: domainId,
                OR: [
                    { deployment: { userId } },
                    {
                        deployment: {
                            project: {
                                OR: [
                                    { userId },
                                    { members: { some: { userId, role: { in: ['OWNER', 'ADMIN', 'DEVELOPER'] } } } }
                                ]
                            }
                        }
                    }
                ]
            },
            include: { vps: true },
        });

        if (!domain) {
            throw Object.assign(new Error('Domain not found'), { statusCode: 404, errorCode: 'DOMAIN_NOT_FOUND' });
        }

        if (domain.status !== 'ACTIVE') {
            throw Object.assign(
                new Error(`Domain is not active (current status: ${domain.status}). Ensure the domain is attached before issuing SSL.`),
                { statusCode: 422, errorCode: 'DOMAIN_NOT_ACTIVE' }
            );
        }

        const vps = domain.vps;
        if (!vps) {
            throw Object.assign(new Error('VPS not found for this domain'), { statusCode: 404, errorCode: 'VPS_NOT_FOUND' });
        }

        const isDnsValid = await this.verifyDNS(domain.domainName, vps.ipAddress);
        if (!isDnsValid) {
            throw Object.assign(
                new Error(`DNS check failed: ${domain.domainName} does not currently point to VPS IP ${vps.ipAddress}. Please ensure your A record is configured.`),
                { statusCode: 422, errorCode: 'DNS_NOT_POINTED' }
            );
        }

        const ssh = new SSHService();
        try {
            const auth = vps.authType === 'key'
                ? { privateKey: this.decrypt(vps.encryptedPrivateKey!) }
                : { password: this.decrypt(vps.encryptedPassword!) };

            await ssh.connect({ host: vps.ipAddress, port: vps.port, username: vps.username, ...auth });
            await ssh.execute(`curl -k -fsS https://${domain.domainName} >/dev/null 2>&1 || true`);
        } catch {
        } finally {
            ssh.disconnect();
        }

        await prisma.domain.update({
            where: { id: domainId },
            data: { sslStatus: 'PENDING', sslVerifiedAt: null, sslExpiresAt: null, sslIssuer: null, sslError: null, sslRetryCount: 0, sslNextRetryAt: new Date() },
        });
        await queueTLSVerification(domainId);
        return { success: true, sslStatus: 'PENDING' };
    }

    static async setAutoHttps(userId: string, domainId: string, _enabled: boolean) {
        const domain = await prisma.domain.findFirst({
            where: {
                id: domainId,
                OR: [
                    { deployment: { userId } },
                    {
                        deployment: {
                            project: {
                                OR: [
                                    { userId },
                                    { members: { some: { userId, role: { in: ['OWNER', 'ADMIN', 'DEVELOPER'] } } } }
                                ]
                            }
                        }
                    }
                ]
            },
            include: { vps: true },
        });
        if (!domain) throw Object.assign(new Error('Domain not found'), { statusCode: 404 });

        return prisma.domain.update({
            where: { id: domainId },
            data: { status: domain.status },
        });
    }

    private static decrypt(encryptedString: string) {
        const [iv, tag, content] = encryptedString.split(':');
        return encryptionService.decrypt({ iv, tag, content });
    }
}

function normalizeDomain(domainName: string) {
    const clean = String(domainName || '').trim().toLowerCase();
    if (!clean || /^https?:\/\//i.test(clean) || clean.includes('/') || clean.includes(' ') || clean.includes('_')) {
        throw domainError('domain_validation', 'Domain must not include protocol, paths, spaces, or invalid characters', 'INVALID_DOMAIN_FORMAT');
    }
    if (clean.length > 253 || clean.includes('..') || !clean.includes('.')) {
        throw domainError('domain_validation', 'Enter a valid root domain or subdomain', 'INVALID_DOMAIN_FORMAT');
    }
    const labels = clean.split('.');
    if (labels.length < 2 || labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) || !/^[a-z]{2,63}$/.test(labels[labels.length - 1])) {
        throw domainError('domain_validation', 'Domain format is invalid', 'INVALID_DOMAIN_FORMAT');
    }
    return clean;
}

function domainError(stage: string, message: string, errorCode: string) {
    const error = new Error(message) as Error & { stage: string; errorCode: string };
    error.stage = stage;
    error.errorCode = errorCode;
    return error;
}

function shellQuote(value: string | number) {
    return `'${String(value).replace(/'/g, `'\\''`)}'`;
}
