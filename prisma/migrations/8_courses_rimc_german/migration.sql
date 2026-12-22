-- Catalogue courses for the RIMC and German programmes advertised on the website pamphlets, so their
-- applicants can be enrolled in batches and billed. Published straight away (the website already
-- links to them). INSERT IGNORE: a course an admin already created with the same code or slug is
-- left as it is.
INSERT IGNORE INTO `courses` (`code`, `slug`, `title`, `description`, `status`, `sort_order`) VALUES
  ('RIMC', 'rimc', 'RIMC Entrance',
   'Preparation for the Rashtriya Indian Military College (Dehradun) entrance exam for Class VIII: Mathematics, English and General Knowledge, plus viva practice.',
   'PUBLISHED', 0),
  ('GERMAN', 'german-language', 'German Language A1-A2',
   'German language classes from A1 to A2 with interview preparation, for students and nurses planning to study or work in Germany.',
   'PUBLISHED', 0),
  ('STUDY-DE', 'study-in-germany', 'Study in Germany (Ausbildung)',
   'Guidance and language preparation for Ausbildung (paid vocational training) and study programmes in Germany, through to the visa.',
   'PUBLISHED', 0);
