import { BRAND } from '@ztr/sdk';
import { Container } from '@/components/common/container';

export function Footer() {
  return (
    <footer>
      <Container className="py-5 text-center text-sm text-muted-foreground md:text-start">
        {new Date().getFullYear()} © {BRAND.name}
      </Container>
    </footer>
  );
}
