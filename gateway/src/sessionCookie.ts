export const SESSION_COOKIE = 'softether_console_connection';

export const cookieOptions = (id: string) => ({
  httpOnly: true,
  path: `/api/connections/${id}`,
  sameSite: 'strict' as const,
  secure: 'auto' as const,
});
