// Uploaded pictures are stored by the API, which can be on another address.
export const avatarSrc = (url) =>
  url?.startsWith('/uploads/') ? `${import.meta.env.VITE_API_URL}${url}` : url;
