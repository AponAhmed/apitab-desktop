// Bundled only into the script sandbox and handed to user scripts as-is, so
// their real typings would add nothing.
declare module 'chai';
declare module 'lodash';
declare module 'crypto-js';
declare module 'tv4';

// The trailing slash picks the npm package over Node's built-in of the same name.
declare module 'url/';
declare module 'querystring-es3';
