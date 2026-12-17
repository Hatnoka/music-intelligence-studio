/** @type {import('next').NextConfig} */
const nextConfig = {
  transpilePackages: ['@mis/shared-types', '@mis/ui', '@mis/music-ir', '@mis/music-diff', '@mis/midi-io', '@mis/piano-playback', '@mis/piano-roll'],
};

export default nextConfig;
