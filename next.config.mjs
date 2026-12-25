/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  cleanDistDir: false,
  experimental: {
    instrumentationHook: true,
  },
};

export default nextConfig;
