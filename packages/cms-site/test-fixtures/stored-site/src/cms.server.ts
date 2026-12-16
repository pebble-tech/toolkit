// The CMS, held by the test that runs this site in its own process.
export type Post = {
  slug: string;
  title: string;
  published: boolean;
  noindex?: boolean;
  secret?: boolean;
  forced?: boolean;
};
type Cms = { down: boolean; footerDown: boolean; posts: Post[] };

const cms = () => (globalThis as unknown as { fixtureCms: Cms }).fixtureCms;

export function readPosts(): Post[] {
  if (cms().down) throw new Error('the CMS is down');
  return cms().posts;
}
export function readFooter(): string {
  if (cms().down || cms().footerDown) throw new Error('the CMS is down');
  return 'Footer from the CMS';
}
