/**
 * Server component — fetches categories from the DB and passes them
 * to the client Navbar so the mega menu reflects real data.
 * Categories are cached for 10 minutes — they change rarely and this
 * component renders on every page in the app.
 */
import { unstable_cache } from "next/cache"
import { getCategories } from "@/lib/categories"
import { withDbFallback } from "@/lib/db-resilience"
import Navbar from "./Navbar"

interface NavbarWrapperProps {
  transparentHero?: boolean
}

const getCachedCategories = unstable_cache(
  async () => {
    const { data } = await withDbFallback(() => getCategories(), [])
    return data
  },
  ["navbar-categories"],
  { revalidate: 600, tags: ["categories"] } // 10 minutes
)

export default async function NavbarWrapper({ transparentHero = false }: NavbarWrapperProps) {
  const categories = await getCachedCategories()
  return <Navbar transparentHero={transparentHero} categories={categories} />
}
