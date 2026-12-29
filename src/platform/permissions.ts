import type { PlatformConfig, Role } from './types';

export function own<T>(record: Record<string, T>, key: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(record, key)
    ? record[key]
    : undefined;
}

export function allows(
  config: PlatformConfig,
  from: string,
  to: string,
  action: 'message' | 'wake' | 'steer' | 'command' | 'admin',
): boolean {
  const sender = own(config.participants, from);
  const recipient = own(config.participants, to);
  if (!sender || !recipient || from === to || recipient.block.includes(from))
    return false;
  const role: Role | undefined = own(config.roles, sender.role);
  return (
    role?.[action]?.some(
      (grant) =>
        (grant.to.includes('*') || grant.to.includes(recipient.role)) &&
        (grant.scope === 'global' ||
          Object.values(config.teams).some(
            (members) => members.includes(from) && members.includes(to),
          )),
    ) ?? false
  );
}
