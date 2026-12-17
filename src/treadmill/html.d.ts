// Wrangler's default module rules import *.html as a text string.
declare module "*.html" {
  const content: string;
  export default content;
}
