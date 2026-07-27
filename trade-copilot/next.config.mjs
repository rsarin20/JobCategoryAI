/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // Belt-and-braces: nothing secret may ever be inlined into the client bundle.
  // `env` is intentionally empty — secrets are read via process.env in server code only.
  env: {},
};

export default nextConfig;
