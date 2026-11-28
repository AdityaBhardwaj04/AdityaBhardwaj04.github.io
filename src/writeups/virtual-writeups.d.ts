declare module 'virtual:writeups' {
  /** All published writeups (local + external), newest first. */
  const writeups: import('./types').WriteupMeta[];
  export default writeups;
}
