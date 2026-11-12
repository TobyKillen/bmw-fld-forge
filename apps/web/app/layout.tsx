import type { Metadata } from 'next';import './globals.css';
export const metadata:Metadata={title:'FDL Forge',description:'Local-first BMW coding inspection and backup workspace'};
export default function RootLayout({children}:{children:React.ReactNode}){return <html lang="en"><body>{children}</body></html>}
