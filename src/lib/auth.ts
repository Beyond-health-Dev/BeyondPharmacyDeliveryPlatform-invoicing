import NextAuth from "next-auth";
import Credentials from "next-auth/providers/credentials";
import bcrypt from "bcryptjs";
import { prisma } from "./db";

export const { handlers, signIn, signOut, auth } = NextAuth({
  providers: [
    Credentials({
      name: "credentials",
      credentials: {
        email: { label: "Email", type: "email" },
        password: { label: "Password", type: "password" },
      },
      async authorize(credentials) {
        if (!credentials?.email || !credentials?.password) return null;

        const user = await prisma.user.findUnique({
          where: { email: credentials.email as string },
          include: { store: true },
        });

        if (
          !user?.isActive ||
          (user.storeId && !user.store?.isActive) ||
          (user.role === "DRIVER" && !user.storeId)
        )
          return null;

        const passwordMatch = await bcrypt.compare(credentials.password as string, user.passwordHash);

        if (!passwordMatch) return null;

        return {
          id: user.id,
          authVersion: user.authVersion,
          email: user.email,
          name: user.name,
          role: user.role,
          storeId: user.storeId || null,
          storeSlug: user.store?.slug || null,
        };
      },
    }),
  ],
  callbacks: {
    async jwt({ token, user }) {
      if (user) {
        token.role = (user as { role: string }).role;
        token.id = user.id;
        token.authVersion = user.authVersion;
        token.storeId = (user as { storeId?: string | null }).storeId || null;
        token.storeSlug = (user as { storeSlug?: string | null }).storeSlug || null;
      }
      if (!user) {
        if (typeof token.id !== "string") return null;
        const current = await prisma.user.findUnique({
          where: { id: token.id },
          select: {
            isActive: true,
            role: true,
            storeId: true,
            authVersion: true,
            store: { select: { isActive: true, slug: true } },
          },
        });
        if (
          !current?.isActive ||
          current.authVersion !== (token.authVersion ?? 0) ||
          current.role !== token.role ||
          current.storeId !== token.storeId ||
          (current.storeId && !current.store?.isActive) ||
          (current.role === "DRIVER" && !current.storeId)
        )
          return null;
        token.storeSlug = current.store?.slug ?? null;
      }
      return token;
    },
    async session({ session, token }) {
      if (session.user) {
        session.user.role = token.role as string;
        session.user.id = token.id as string;
        session.user.storeId = token.storeId as string | null;
        session.user.storeSlug = token.storeSlug as string | null;
      }
      return session;
    },
  },
  pages: {
    signIn: "/login",
  },
});
